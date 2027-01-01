import { beforeEach, describe, expect, it, vi } from "vitest"
import queueWorkerPkg from "../package.json"

const { mockLogInfo, mockLogWarn } = vi.hoisted(() => ({
  mockLogInfo: vi.fn(),
  mockLogWarn: vi.fn(),
}))
vi.mock("@alook/shared", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@alook/shared")>()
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

import { queries } from "@alook/shared/db"
import { buildPushNotificationPayload } from "./notification-payload"
import { createMobilePushBatchContext, processMobilePush } from "./mobile-push"
import { createPemCredentialFingerprint } from "./providers/token-cache"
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

const defaultDevices = [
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
]

function dependencies() {
  return {
    resolveEligibility: vi.fn(async (): Promise<Map<string, Eligibility>> => (
      new Map([[task.userId, eligible]])
    )),
    getTarget: vi.fn(async () => target),
    listDevicesForUsers: vi.fn(async (_db: unknown, ids: readonly string[]) => (
      new Map(ids.map((id) => [id, defaultDevices]))
    )),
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

const PROCESSED_SENT = { outcome: "processed", attempted: 1, sent: 1, invalidated: 0 } as const
const DEFERRED_DESKTOP = { outcome: "deferred", reason: "desktop_active", delaySeconds: 120 } as const
const makePushTask = (messageId: string, userId: string, installationId?: string) => ({
  version: 1 as const,
  kind: "mobile-push" as const,
  messageId,
  userId,
  ...(installationId ? { installationId } : {}),
})
const oneIosDevice = (uid: string) => [{ ...defaultDevices[0]!, userId: uid, installationId: `inst-${uid}` }]

function makeEnvWithWsDo(wsFetch: ReturnType<typeof vi.fn>, token?: string): Env {
  return {
    ...env,
    TASK_QUEUE: { sendBatch: vi.fn(async () => undefined) },
    WS_DO_WORKER: { fetch: wsFetch },
    ...(token ? { ALOOK_INTERNAL_TOKEN: token } : {}),
  } as unknown as Env
}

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
    expect(deps.listDevicesForUsers).not.toHaveBeenCalled()
  })

  it("sends only the selected device and soft-disables an invalid token", async () => {
    const deps = dependencies()

    await expect(processMobilePush({} as never, env, task, deps)).resolves.toEqual(PROCESSED_SENT)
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
    deps.listDevicesForUsers.mockResolvedValue(new Map([[task.userId, [{
      id: "device-ios",
      installationId: "installation-ios",
      platform: "ios" as const,
      providerEnvironment: "sandbox" as const,
      providerTokenEncrypted: "sensitive-ciphertext",
    }]]]))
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
    deps.listDevicesForUsers.mockResolvedValue(new Map([[task.userId, [{
      id: "device-android",
      installationId: "installation-android",
      platform: "android" as const,
      providerEnvironment: "production" as const,
      providerTokenEncrypted: "ciphertext-android",
    }]]]))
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
      deps.listDevicesForUsers.mockResolvedValue(new Map([[task.userId, defaultDevices.filter(
        (device) => device.platform === (provider === "apns" ? "ios" : "android"),
      )]]))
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
    await expect(processMobilePush({} as never, env, androidTask, deps)).resolves.toEqual(PROCESSED_SENT)
    await expect(processMobilePush({} as never, env, androidTask, deps)).resolves.toEqual(PROCESSED_SENT)

    expect(createAccessToken).toHaveBeenCalledTimes(1)
    expect(deps.sendFcm).toHaveBeenCalledTimes(2)
    expect(deps.sendFcm).toHaveBeenNthCalledWith(1, expect.objectContaining({ accessToken: "cached-fcm-token" }))
    expect(deps.sendFcm).toHaveBeenNthCalledWith(2, expect.objectContaining({ accessToken: "cached-fcm-token" }))
  })

  it("skips when no active devices remain without loading message target details", async () => {
    const deps = dependencies()
    deps.listDevicesForUsers.mockResolvedValue(new Map())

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
  expect(deps.getTarget).not.toHaveBeenCalled()
  expect(deps.sendApns).not.toHaveBeenCalled()
  expect(deps.sendFcm).not.toHaveBeenCalled()
})

it("A2: batch context performs 0 getTarget message-body reads when all eligible users split across >=2 devices", async () => {
  const tasks = [
    makePushTask("msg-split-only", "u-multi-1"),
    makePushTask("msg-split-only", "u-multi-2"),
  ]
  const twoDevices = [
    { id: "d1", installationId: "inst-1", platform: "ios" as const, providerEnvironment: "sandbox" as const, providerTokenEncrypted: "c1" },
    { id: "d2", installationId: "inst-2", platform: "android" as const, providerEnvironment: "production" as const, providerTokenEncrypted: "c2" },
  ]
  const deps = {
    ...dependencies(),
    resolveEligibility: vi.fn(async (_db: unknown, ids: string[]) => new Map(ids.map((id) => [id, eligible]))),
    listDevicesForUsers: vi.fn(async (_db: unknown, ids: readonly string[]) => new Map(ids.map((id) => [id, twoDevices]))),
  }

  const batchContext = createMobilePushBatchContext({} as never, tasks, deps)
  const results = await Promise.all(
    tasks.map((t) => processMobilePush({} as never, env, t, deps, batchContext)),
  )

  expect(results).toEqual([
    { outcome: "queued", devices: 2 },
    { outcome: "queued", devices: 2 },
  ])
  expect(deps.getTarget).not.toHaveBeenCalled()
  expect(deps.buildPayload).not.toHaveBeenCalled()
})

it("A2: delivers directly without queue bounce when user has a single active device", async () => {
  const deps = dependencies()
  deps.listDevicesForUsers.mockResolvedValue(new Map([[task.userId, [defaultDevices[0]!]]]))
  deps.sendApns.mockResolvedValue({ outcome: "sent" })
  const { installationId: _installationId, ...rootTask } = task
  expect(await processMobilePush({} as never, env, rootTask, deps)).toEqual(PROCESSED_SENT)
  expect(env.TASK_QUEUE.sendBatch).not.toHaveBeenCalled()
  expect(deps.sendApns).toHaveBeenCalledTimes(1)
})

it("A2: coalesces a 25-user same-message batch into 1 eligibility + 1 devices + 1 target lookup", async () => {
  const userIds = Array.from({ length: 25 }, (_, i) => `user-${i}`)
  const tasks = userIds.map((userId) => makePushTask("msg-batch-25", userId))
  const deps = {
    ...dependencies(),
    resolveEligibility: vi.fn(async (_db: unknown, ids: string[]) =>
      new Map(ids.map((id) => [id, eligible])),
    ),
    listDevicesForUsers: vi.fn(async (_db: unknown, ids: readonly string[]) =>
      new Map(ids.map((id) => [id, oneIosDevice(id)])),
    ),
  }
  deps.sendApns.mockResolvedValue({ outcome: "sent" })

  const batchContext = createMobilePushBatchContext({} as never, tasks, deps)
  const results = await Promise.all(
    tasks.map((t) => processMobilePush({} as never, env, t, deps, batchContext)),
  )

  expect(results).toHaveLength(25)
  expect(results.every((r) => r.outcome === "processed" && r.sent === 1)).toBe(true)
  expect(deps.resolveEligibility).toHaveBeenCalledTimes(1)
  expect(deps.listDevicesForUsers).toHaveBeenCalledTimes(1)
  expect(deps.getTarget).toHaveBeenCalledTimes(1)
})

it("A2: batch context enforces skip-before-content privacy when no user is eligible or has active devices", async () => {
  const tasks = [
    makePushTask("msg-priv-1", "u-muted"),
    makePushTask("msg-priv-1", "u-forbidden"),
  ]
  const deps = {
    ...dependencies(),
    resolveEligibility: vi.fn(async () =>
      new Map<string, Eligibility>([
        ["u-muted", { currentLevel: "nothing", hasAttention: false, isUnread: true, isReadable: true }],
        ["u-forbidden", { currentLevel: "all", hasAttention: true, isUnread: true, isReadable: false }],
      ]),
    ),
    listDevicesForUsers: vi.fn(async () => new Map()),
  }

  const batchContext = createMobilePushBatchContext({} as never, tasks, deps)
  const results = await Promise.all(
    tasks.map((t) => processMobilePush({} as never, env, t, deps, batchContext)),
  )

  expect(results).toEqual([
    { outcome: "skip", reason: "muted" },
    { outcome: "skip", reason: "forbidden" },
  ])
  expect(deps.listDevicesForUsers).not.toHaveBeenCalled()
  expect(deps.getTarget).not.toHaveBeenCalled()
})

it("A2: createPemCredentialFingerprint caches valid PEM SHA-256 digest and skips invalid PEM", async () => {
  const digestSpy = vi.spyOn(crypto.subtle, "digest")
  const pem = "-----BEGIN PRIVATE KEY-----\nAQIDBA==\n-----END PRIVATE KEY-----"
  const fp1 = await createPemCredentialFingerprint("apns", ["team-cache-test", "key-cache-test"], pem)
  const fp2 = await createPemCredentialFingerprint("apns", ["team-cache-test", "key-cache-test"], pem)
  expect(fp1).toBe(fp2)
  expect(digestSpy).toHaveBeenCalledTimes(1)

  await expect(
    createPemCredentialFingerprint("apns", ["team-bad", "key-bad"], "not-a-valid-pem"),
  ).rejects.toThrow()

  // Evicts oldest cached entry when exceeding MAX_PEM_FINGERPRINT_CACHE_SIZE (64)
  for (let i = 0; i < 66; i += 1) {
    const fp = await createPemCredentialFingerprint("apns", [`team-evict-${i}`, "key-evict"], pem)
    expect(fp.length).toBeGreaterThan(0)
  }
  digestSpy.mockRestore()
})

it("memoizes notification copy once per messageId across multi-recipient fan-out while preserving per-user routes", async () => {
  const { buildPushNotificationPayload } = await import("./notification-payload")
  const recipients = ["u-1", "u-2", "u-3", "u-4", "u-5"]
  const tasks = recipients.map((userId) => ({
    version: 1 as const,
    kind: "mobile-push" as const,
    messageId: "msg-copy-memo-1",
    userId,
    installationId: `inst-${userId}`,
  }))
  const receivedPayloads: Array<{ notificationId: string; title: string; body: string; viewerUserId: string }> = []
  const deps = {
    ...dependencies(),
    resolveEligibility: vi.fn(async () => new Map(recipients.map((uid) => [uid, eligible]))),
    listDevicesForUsers: vi.fn(async (_db: unknown, ids: readonly string[]) =>
      new Map(ids.map((uid) => [uid, [{
        ...defaultDevices[0]!,
        id: `dev-${uid}`,
        installationId: `inst-${uid}`,
      }]])),
    ),
    getTarget: vi.fn(async () => ({
      ...target,
      messageId: "msg-copy-memo-1",
      content: "**Release** ready with ||secret||",
    })),
    buildPayload: buildPushNotificationPayload,
    sendApns: vi.fn(async ({ payload }: { payload: { notificationId: string; title: string; body: string; route: { viewerUserId: string } } }) => {
      receivedPayloads.push({
        notificationId: payload.notificationId,
        title: payload.title,
        body: payload.body,
        viewerUserId: payload.route.viewerUserId,
      })
      return { outcome: "sent" as const }
    }),
  }

  const batchContext = createMobilePushBatchContext({} as never, tasks, deps)
  const copy1 = await batchContext.getNotificationCopy("msg-copy-memo-1")
  const copy2 = await batchContext.getNotificationCopy("msg-copy-memo-1")
  expect(copy1).toBe(copy2)

  await Promise.all(tasks.map((t) => processMobilePush({} as never, env, t, deps, batchContext)))

  expect(deps.getTarget).toHaveBeenCalledTimes(1)
  expect(receivedPayloads).toHaveLength(5)
  expect(new Set(receivedPayloads.map((p) => p.notificationId)).size).toBe(5)
  expect(new Set(receivedPayloads.map((p) => p.viewerUserId)).size).toBe(5)
  expect(receivedPayloads.every((p) => p.body === "Release ready with [Spoiler]")).toBe(true)
})

describe("desktop-active mobile push deferral and suppression", () => {
  beforeEach(() => vi.clearAllMocks())

  it("defers first pass by 120s before multi-device fan-out when desktop is active", async () => {
    const deps = dependencies()
    const wsFetch = vi.fn(async () => Response.json({ activeUserIds: ["user-1"] }))
    const runtimeEnv = makeEnvWithWsDo(wsFetch, "secret-token")
    const { installationId: _installationId, ...rootTask } = task

    await expect(processMobilePush({} as never, runtimeEnv, rootTask, deps)).resolves.toEqual(DEFERRED_DESKTOP)

    expect(wsFetch).toHaveBeenCalledWith(
      "http://internal/presence/desktop-active",
      expect.objectContaining({
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          Authorization: "Bearer secret-token",
        },
        body: JSON.stringify({ ids: ["user-1"] }),
      }),
    )
    expect(runtimeEnv.TASK_QUEUE.sendBatch).toHaveBeenCalledWith([{
      body: { ...rootTask, deferredAfterDesktopActive: true },
      delaySeconds: 120,
    }])
    expect(deps.getTarget).not.toHaveBeenCalled()
    expect(deps.sendApns).not.toHaveBeenCalled()
    expect(deps.sendFcm).not.toHaveBeenCalled()
  })

  it("suppresses deferred pass when desktop is still active without re-deferring", async () => {
    const deps = dependencies()
    const wsFetch = vi.fn(async () => Response.json({ activeUserIds: ["user-1"] }))
    const runtimeEnv = makeEnvWithWsDo(wsFetch)
    const deferredTask = { ...task, deferredAfterDesktopActive: true as const }

    await expect(processMobilePush({} as never, runtimeEnv, deferredTask, deps)).resolves.toEqual({
      outcome: "skip",
      reason: "desktop_active",
    })
    expect(runtimeEnv.TASK_QUEUE.sendBatch).not.toHaveBeenCalled()
    expect(deps.getTarget).not.toHaveBeenCalled()
    expect(deps.sendApns).not.toHaveBeenCalled()
  })

  it("delivers deferred pass normally when desktop became inactive", async () => {
    const deps = dependencies()
    const wsFetch = vi.fn(async () => Response.json({ activeUserIds: [] }))
    const runtimeEnv = makeEnvWithWsDo(wsFetch)
    const deferredTask = { ...task, deferredAfterDesktopActive: true as const }

    await expect(processMobilePush({} as never, runtimeEnv, deferredTask, deps)).resolves.toEqual(PROCESSED_SENT)
    expect(deps.sendApns).toHaveBeenCalledTimes(1)
  })

  it("skips as already_read without calling WS_DO_WORKER when user read message during deferral", async () => {
    const deps = dependencies()
    deps.resolveEligibility.mockResolvedValue(new Map([[task.userId, { ...eligible, isUnread: false }]]))
    const wsFetch = vi.fn(async () => Response.json({ activeUserIds: ["user-1"] }))
    const runtimeEnv = makeEnvWithWsDo(wsFetch)

    await expect(processMobilePush(
      {} as never,
      runtimeEnv,
      { ...task, deferredAfterDesktopActive: true as const },
      deps,
    )).resolves.toEqual({ outcome: "skip", reason: "already_read" })
    expect(wsFetch).not.toHaveBeenCalled()
  })

  it.each([
    ["throws", vi.fn(async () => { throw new DOMException("Timed out", "TimeoutError") })],
    ["non-2xx (503)", vi.fn(async () => new Response("unavailable", { status: 503 }))],
    ["rolling-deploy 404", vi.fn(async () => new Response("not found", { status: 404 }))],
    ["rolling-deploy 426", vi.fn(async () => new Response("Expected WebSocket", { status: 426 }))],
    ["invalid json", vi.fn(async () => new Response("not-json", { status: 200 }))],
    ["malformed body", vi.fn(async () => Response.json({ activeUserIds: [42] }))],
  ])("fails open and delivers push when WS_DO_WORKER %s", async (_label, wsFetch) => {
    const deps = dependencies()
    const runtimeEnv = makeEnvWithWsDo(wsFetch)

    await expect(processMobilePush({} as never, runtimeEnv, task, deps)).resolves.toEqual(PROCESSED_SENT)
    expect(deps.sendApns).toHaveBeenCalledTimes(1)
    expect(mockLogWarn).toHaveBeenCalledWith(
      "mobile_push_desktop_active_check_failed",
      expect.objectContaining({ userCount: 1 }),
    )
  })

  it("fails open and delivers push when WS_DO_WORKER binding is missing", async () => {
    const deps = dependencies()
    const envWithoutWs = { ...env, WS_DO_WORKER: undefined } as unknown as Env

    await expect(processMobilePush({} as never, envWithoutWs, task, deps)).resolves.toEqual(PROCESSED_SENT)
    expect(deps.sendApns).toHaveBeenCalledTimes(1)
    expect(mockLogWarn).not.toHaveBeenCalled()
  })

  it("handles per-installationId tasks and retries deferred pushes after transient APNs failures without re-deferring", async () => {
    const deps = dependencies()
    const wsFetch = vi.fn(async () => Response.json({ activeUserIds: ["user-1"] }))
    const runtimeEnv = makeEnvWithWsDo(wsFetch)

    await expect(processMobilePush({} as never, runtimeEnv, task, deps)).resolves.toEqual(DEFERRED_DESKTOP)
    expect(runtimeEnv.TASK_QUEUE.sendBatch).toHaveBeenCalledWith([{
      body: { ...task, deferredAfterDesktopActive: true },
      delaySeconds: 120,
    }])

    wsFetch.mockResolvedValue(Response.json({ activeUserIds: [] }))
    const deferredTask = { ...task, deferredAfterDesktopActive: true as const }
    deps.sendApns.mockRejectedValueOnce(new PushProviderError("apns", "provider_send", 503, "transient"))
    await expect(processMobilePush({} as never, runtimeEnv, deferredTask, deps)).rejects.toThrow()

    deps.sendApns.mockResolvedValueOnce({ outcome: "sent" })
    await expect(processMobilePush({} as never, runtimeEnv, deferredTask, deps)).resolves.toEqual(PROCESSED_SENT)
    expect(runtimeEnv.TASK_QUEUE.sendBatch).toHaveBeenCalledTimes(1)
    expect(deps.sendApns).toHaveBeenCalledTimes(2)
  })

  it("batches desktop-active lookup once per message only for eligible users with active devices", async () => {
    const tasks = [
      makePushTask("msg-desk-batch", "u-active-desk"),
      makePushTask("msg-desk-batch", "u-inactive-desk"),
      makePushTask("msg-desk-batch", "u-no-devices"),
      makePushTask("msg-desk-batch", "u-already-read"),
    ]
    const oneDevice = [defaultDevices[0]!]
    const deps = {
      ...dependencies(),
      resolveEligibility: vi.fn(async () => new Map<string, Eligibility>([
        ["u-active-desk", eligible],
        ["u-inactive-desk", eligible],
        ["u-no-devices", eligible],
        ["u-already-read", { ...eligible, isUnread: false }],
      ])),
      listDevicesForUsers: vi.fn(async () => new Map([
        ["u-active-desk", oneDevice],
        ["u-inactive-desk", oneDevice],
        ["u-no-devices", []],
      ])),
    }
    const wsFetch = vi.fn(async (_input: string, _init?: RequestInit) => Response.json({ activeUserIds: ["u-active-desk"] }))
    const runtimeEnv = makeEnvWithWsDo(wsFetch)
    const batchContext = createMobilePushBatchContext({} as never, tasks, deps, runtimeEnv)

    const results = await Promise.all(
      tasks.map((t) => processMobilePush({} as never, runtimeEnv, t, deps, batchContext)),
    )

    expect(results).toEqual([
      DEFERRED_DESKTOP,
      PROCESSED_SENT,
      { outcome: "skip", reason: "no_active_devices" },
      { outcome: "skip", reason: "already_read" },
    ])
    expect(wsFetch).toHaveBeenCalledTimes(1)
    expect(JSON.parse(String(wsFetch.mock.calls[0]?.[1]?.body))).toEqual({
      ids: ["u-active-desk", "u-inactive-desk"],
    })
  })

  it("records push.deliver WAE events for APNs sent, invalid-token, and provider error", async () => {
    const writeDataPoint = vi.fn()
    const analyticsEnv = { ...env, ANALYTICS: { writeDataPoint } as unknown as AnalyticsEngineDataset }
    const deps = dependencies()

    await processMobilePush({} as never, analyticsEnv, task, deps)
    deps.sendApns.mockResolvedValueOnce({ outcome: "invalid-token" })
    await processMobilePush({} as never, analyticsEnv, task, deps)
    deps.sendApns.mockRejectedValueOnce(new PushProviderError("apns", "provider_send", 503, "down"))
    await expect(processMobilePush({} as never, analyticsEnv, task, deps)).rejects.toThrow()

    expect(writeDataPoint.mock.calls.map((c) => [c[0].blobs[1], c[0].blobs[2], c[0].blobs[5], c[0].blobs[6], c[0].blobs[7], c[0].blobs[8], c[0].blobs[9]])).toEqual([
      ["push.deliver", "user-1", queueWorkerPkg.version, "apns", "ios", "ok", ""],
      ["push.e2e_dispatch", "user-1", queueWorkerPkg.version, "apns", "dispatch", "ok", ""],
      ["push.deliver", "user-1", queueWorkerPkg.version, "apns", "ios", "error", "invalid_token"],
      ["push.e2e_dispatch", "user-1", queueWorkerPkg.version, "apns", "dispatch", "error", "invalid_token"],
      ["push.deliver", "user-1", queueWorkerPkg.version, "apns", "ios", "error", "provider_send"],
      ["push.e2e_dispatch", "user-1", queueWorkerPkg.version, "apns", "dispatch", "error", "provider_send"],
    ])
  })

  it(
    "records push.e2e_dispatch for APNs/FCM ok/error/deferred with skew clamp, fail-open, and 0 D1 calls",
    async () => {
    const nowMs = Date.parse("2027-01-01T12:00:05.000Z")
    const dateSpy = vi.spyOn(Date, "now").mockReturnValue(nowMs)
    const writeDataPoint = vi.fn()
    const strictZeroD1 = new Proxy({}, {
      get() {
        throw new Error("D1 must not be touched by push.e2e_dispatch recording")
      },
    }) as never
    try {
      const analyticsEnv = { ...env, ANALYTICS: { writeDataPoint } as unknown as AnalyticsEngineDataset }
      const makeDeps = (createdAt: string | undefined) => {
        const d = dependencies()
        d.getTarget.mockResolvedValue({ ...target, ...(createdAt ? { createdAt } : {}) })
        d.sendFcm.mockResolvedValue({ outcome: "sent" })
        return d
      }

      // 1. APNs ok with real E2E createdAt -> dispatch_done (5000ms)
      await processMobilePush(strictZeroD1, analyticsEnv, task, makeDeps("2027-01-01T12:00:00.000Z"))
      // 2. FCM ok deferred after desktop active -> target: "deferred"
      const fcmTask = { ...task, installationId: "installation-android", deferredAfterDesktopActive: true as const }
      await processMobilePush(strictZeroD1, analyticsEnv, fcmTask, makeDeps("2027-01-01T11:58:00.000Z"))
      // 3. FCM invalid-payload + negative clock skew (createdAt in future) -> clamped to >= 0
      const fcmRejectDeps = makeDeps("2027-01-01T12:05:00.000Z")
      fcmRejectDeps.sendFcm.mockResolvedValueOnce({ outcome: "invalid-payload" })
      const androidTask = { ...task, installationId: "installation-android" }
      await processMobilePush(strictZeroD1, analyticsEnv, androidTask, fcmRejectDeps)
      // 4. FCM oauth_fetch provider error
      const fcmErrDeps = makeDeps("2027-01-01T12:00:04.250Z")
      fcmErrDeps.getFcmAccessToken.mockRejectedValueOnce(new PushProviderError("fcm", "oauth_fetch", 500, "down"))
      await expect(
        processMobilePush(strictZeroD1, analyticsEnv, androidTask, fcmErrDeps),
      ).rejects.toThrow()

      const e2eCalls = writeDataPoint.mock.calls
        .map((c) => c[0])
        .filter((dp) => dp.blobs[1] === "push.e2e_dispatch")
      expect(e2eCalls.map((dp) => [dp.blobs[6], dp.blobs[7], dp.blobs[8], dp.blobs[9], dp.doubles[0]])).toEqual([
        ["apns", "dispatch", "ok", "", 5_000],
        ["fcm", "deferred", "ok", "", 125_000],
        ["fcm", "dispatch", "error", "invalid_payload", 0],
        ["fcm", "dispatch", "error", "oauth_fetch", 750],
      ])

      // 5. Missing ANALYTICS binding & throwing writeDataPoint are 100% silent fail-open
      const noAnalyticsRes = await processMobilePush(
        strictZeroD1,
        { ...env, ANALYTICS: undefined },
        task,
        makeDeps("2027-01-01T12:00:04.000Z"),
      )
      expect(noAnalyticsRes).toEqual({ outcome: "processed", attempted: 1, sent: 1, invalidated: 0 })

      const throwingEnv = {
        ...env,
        ANALYTICS: {
          writeDataPoint: vi.fn(() => { throw new Error("WAE unavailable") }),
        } as unknown as AnalyticsEngineDataset,
      }
      const throwingRes = await processMobilePush(
        strictZeroD1,
        throwingEnv,
        task,
        makeDeps("2027-01-01T12:00:04.000Z"),
      )
      expect(throwingRes).toEqual({ outcome: "processed", attempted: 1, sent: 1, invalidated: 0 })
    } finally {
      dateSpy.mockRestore()
    }
  })

  it("batches eligibility, devices, desktop-active (>200 chunked), and targets across distinct messageIds", async () => {
    const distinctTasks = [
      makePushTask("m-1", "u-1"),
      makePushTask("m-2", "u-2"),
      makePushTask("m-3", "u-3"),
    ]
    const extraUserIds = Array.from({ length: 205 }, (_, i) => `u-extra-${i}`)

    const eligBatchSpy = vi
      .spyOn(queries.communityNotificationEligibility, "resolveNotificationEligibilityBatch")
      .mockResolvedValueOnce(new Map([
        ["m-1", new Map([["u-1", eligible]])],
        ["m-2", new Map([["u-2", eligible]])],
        ["m-3", new Map([["u-3", { ...eligible, isUnread: false }]])],
      ]))
    const devicesSpy = vi
      .spyOn(queries.communityPushDevice, "listActivePushDevicesForUsers")
      .mockResolvedValueOnce(new Map([
        ["u-1", oneIosDevice("u-1")],
        ["u-2", oneIosDevice("u-2")],
        ...extraUserIds.map((uid) => [uid, oneIosDevice(uid)] as const),
      ]))
    const targetsBatchSpy = vi
      .spyOn(queries.communityNotificationTarget, "getPushNotificationTargetsByIds")
      .mockResolvedValueOnce(new Map([["m-1", { ...target, messageId: "m-1" }]]))
    const wsFetch = vi.fn(async (_input: string, init?: RequestInit) => {
      const ids = (JSON.parse(String(init?.body)) as { ids: string[] }).ids
      return Response.json({ activeUserIds: ids.includes("u-2") ? ["u-2"] : [] })
    })
    const runtimeEnv = makeEnvWithWsDo(wsFetch)
    const deps = dependencies()
    try {
      const batchCtx = createMobilePushBatchContext({} as never, distinctTasks, undefined, runtimeEnv)
      const results = await Promise.all(
        distinctTasks.map((t) => processMobilePush({} as never, runtimeEnv, t, deps, batchCtx)),
      )
      expect(results).toEqual([PROCESSED_SENT, DEFERRED_DESKTOP, { outcome: "skip", reason: "already_read" }])
      expect(eligBatchSpy).toHaveBeenCalledTimes(1)
      expect(devicesSpy).toHaveBeenCalledTimes(1)
      expect(wsFetch).toHaveBeenCalledTimes(2)
      expect(targetsBatchSpy).toHaveBeenCalledTimes(1)
      expect(targetsBatchSpy).toHaveBeenCalledWith({} as never, ["m-1"])
    } finally {
      eligBatchSpy.mockRestore()
      devicesSpy.mockRestore()
      targetsBatchSpy.mockRestore()
    }
  })

  it("falls back per message when cross-message batch eligibility, devices, or targets fail", async () => {
    const distinctTasks = [makePushTask("m-fb-1", "u-fb-1"), makePushTask("m-fb-2", "u-fb-2")]
    const eligBatchSpy = vi
      .spyOn(queries.communityNotificationEligibility, "resolveNotificationEligibilityBatch")
      .mockRejectedValueOnce(new Error("transient batch D1"))
    const eligSingleSpy = vi
      .spyOn(queries.communityNotificationEligibility, "resolveNotificationEligibilityForUsers")
      .mockImplementation(async (_db, userIds) => new Map(userIds.map((u) => [u, eligible])))
    const devicesSpy = vi
      .spyOn(queries.communityPushDevice, "listActivePushDevicesForUsers")
      .mockImplementation(async (_db, userIds) => new Map(userIds.map((u) => [u, oneIosDevice(u)])))
    const targetSingleSpy = vi
      .spyOn(queries.communityNotificationTarget, "getPushNotificationTarget")
      .mockImplementation(async (_db, messageId) => ({ ...target, messageId }))
    const targetBatchSpy = vi
      .spyOn(queries.communityNotificationTarget, "getPushNotificationTargetsByIds")
      .mockRejectedValueOnce(new Error("transient target batch"))
    const runtimeEnv = makeEnvWithWsDo(vi.fn(async () => Response.json({ activeUserIds: [] })))
    const deps = dependencies()
    const runDistinct = () => {
      const ctx = createMobilePushBatchContext({} as never, distinctTasks, undefined, runtimeEnv)
      return Promise.all(distinctTasks.map((t) => processMobilePush({} as never, runtimeEnv, t, deps, ctx)))
    }
    const eligiblePair = () => new Map([
      ["m-fb-1", new Map([["u-fb-1", eligible]])],
      ["m-fb-2", new Map([["u-fb-2", eligible]])],
    ])
    try {
      // Case 1: batch eligibility rejects -> falls back to per-message eligibility/devices/target
      await expect(runDistinct()).resolves.toEqual([PROCESSED_SENT, PROCESSED_SENT])
      expect(eligSingleSpy).toHaveBeenCalledTimes(2)
      expect(targetSingleSpy).toHaveBeenCalledTimes(2)
      expect(mockLogWarn).toHaveBeenCalledWith("mobile_push_batch_fallback", {
        stage: "eligibility",
        errorName: "Error",
      })

      // Case 2: batch eligibility succeeds, batch devices rejects -> logs warning and falls back per message
      eligBatchSpy.mockResolvedValueOnce(eligiblePair())
      devicesSpy.mockRejectedValueOnce("non-error-throw")
      targetSingleSpy.mockClear()
      await expect(runDistinct()).resolves.toEqual([PROCESSED_SENT, PROCESSED_SENT])
      expect(mockLogWarn).toHaveBeenCalledWith("mobile_push_batch_fallback", {
        stage: "devices",
        errorName: "unknown",
      })
      expect(targetSingleSpy).toHaveBeenCalledTimes(2)

      // Case 3: batch eligibility & devices succeed, then batch target lookup rejects -> per-message getTarget fallback
      eligBatchSpy.mockResolvedValueOnce(eligiblePair())
      targetSingleSpy.mockClear()
      await expect(runDistinct()).resolves.toEqual([PROCESSED_SENT, PROCESSED_SENT])
      expect(targetBatchSpy).toHaveBeenCalledTimes(1)
      expect(targetSingleSpy).toHaveBeenCalledTimes(2)
      expect(mockLogWarn).toHaveBeenCalledWith("mobile_push_batch_fallback", {
        stage: "targets",
        errorName: "Error",
      })

      // Case 4: all ineligible -> batch devices returns empty map without querying DB
      eligBatchSpy.mockResolvedValueOnce(new Map([
        ["m-fb-1", new Map([["u-fb-1", { ...eligible, isUnread: false }]])],
        ["m-fb-2", new Map([["u-fb-2", { ...eligible, isUnread: false }]])],
      ]))
      devicesSpy.mockClear()
      await expect(runDistinct()).resolves.toEqual([
        { outcome: "skip", reason: "already_read" },
        { outcome: "skip", reason: "already_read" },
      ])
      expect(devicesSpy).not.toHaveBeenCalled()
    } finally {
      eligBatchSpy.mockRestore()
      eligSingleSpy.mockRestore()
      devicesSpy.mockRestore()
      targetSingleSpy.mockRestore()
      targetBatchSpy.mockRestore()
    }
  })

  it("coalesces desktop-active deferrals and fanouts into chunked sendBatch RPCs", async () => {
    const tasks = Array.from({ length: 105 }, (_, i) => makePushTask("m-coalesce", `u-${i}`))
    const sendBatch = vi.fn<Env["TASK_QUEUE"]["sendBatch"]>()
      .mockResolvedValueOnce({} as Awaited<ReturnType<Env["TASK_QUEUE"]["sendBatch"]>>)
      .mockRejectedValueOnce(new Error("chunk 2 transient queue failure"))
    const runtimeEnv = {
      TASK_QUEUE: { sendBatch },
      WS_DO_WORKER: {
        fetch: vi.fn(async () => new Response(JSON.stringify({
          activeUserIds: Array.from({ length: 95 }, (_, i) => `u-${i}`),
        }))),
      },
    } as unknown as Env
    const deps = {
      ...dependencies(),
      resolveEligibility: vi.fn(async (_db, userIds: readonly string[]) => new Map(
        userIds.map((id) => [
          id,
          { isReadable: true, isUnread: true, currentLevel: "all" as const, hasAttention: true },
        ]),
      )),
      listDevicesForUsers: vi.fn(async (_db, userIds: readonly string[]) => new Map(
        userIds.map((id) => {
          const count = Number(id.slice(2)) >= 95 ? 2 : 1
          return [
            id,
            Array.from({ length: count }, (_, d) => ({
              installationId: `${id}-d${d}`,
              platform: "ios" as const,
              token: `tok-${id}-${d}`,
            })),
          ]
        }),
      )),
      getTarget: vi.fn(async () => null),
    } as unknown as NonNullable<Parameters<typeof processMobilePush>[3]>

    const batchCtx = createMobilePushBatchContext({} as never, tasks, deps, runtimeEnv)
    const settled = await Promise.allSettled(
      tasks.map((task) => processMobilePush({} as never, runtimeEnv, task, deps, batchCtx)),
    )

    // 95 desktop-active deferrals + 10*2=20 multi-device fanouts = 115 outbound messages -> 2 RPCs (100 + 15)
    expect(sendBatch).toHaveBeenCalledTimes(2)
    expect((sendBatch.mock.calls[0]![0] as unknown[]).length).toBe(100)
    expect((sendBatch.mock.calls[1]![0] as unknown[]).length).toBe(15)
    // First 95 desktop-active + first 2 two-device users (95..96 -> 99 msgs) land entirely in chunk 1 -> fulfilled
    expect(settled.slice(0, 97).every((r) => r.status === "fulfilled")).toBe(true)
    // User 97 spans chunk 1 & chunk 2, users 98..104 land in chunk 2 -> rejected so they retry
    expect(settled.slice(97).every((r) => r.status === "rejected")).toBe(true)
  })

  it("skips device and desktop-active lookups for ineligible or no-device groups", async () => {
    const tasks = [
      makePushTask("m-deferred", "u-deferred"),
      makePushTask("m-muted", "u-muted"),
      makePushTask("m-nodev", "u-nodev"),
    ]
    const sendBatch = vi.fn<Env["TASK_QUEUE"]["sendBatch"]>()
      .mockResolvedValue({} as Awaited<ReturnType<Env["TASK_QUEUE"]["sendBatch"]>>)
    const desktopActiveFetch = vi.fn(async (_url: string, init?: RequestInit) => {
      const body = JSON.parse(String(init?.body ?? "{}")) as { ids?: string[] }
      return Response.json({ activeUserIds: (body.ids ?? []).filter((id) => id === "u-deferred") })
    })
    const runtimeEnv = {
      TASK_QUEUE: { sendBatch },
      WS_DO_WORKER: { fetch: desktopActiveFetch },
    } as unknown as Env
    const listDevicesForUsers = vi.fn(async (_db: unknown, userIds: readonly string[]) => new Map(
      userIds.map((id) => [
        id,
        id === "u-deferred"
          ? [{ installationId: "inst-def", platform: "ios" as const, token: "tok-def" }]
          : [],
      ]),
    ))
    const deps = {
      ...dependencies(),
      resolveEligibility: vi.fn(async (_db: unknown, userIds: readonly string[], messageId: string) => new Map(
        userIds.map((id) => [
          id,
          messageId === "m-muted"
            ? { isReadable: true, isUnread: true, currentLevel: "nothing" as const, hasAttention: false }
            : { isReadable: true, isUnread: true, currentLevel: "all" as const, hasAttention: true },
        ]),
      )),
      listDevicesForUsers,
      getTarget: vi.fn(async () => null),
    } as unknown as NonNullable<Parameters<typeof processMobilePush>[3]>

    const batchCtx = createMobilePushBatchContext({} as never, tasks, deps, runtimeEnv)
    const outcomes = await Promise.all(
      tasks.map((task) => processMobilePush({} as never, runtimeEnv, task, deps, batchCtx)),
    )

    expect(outcomes).toEqual([
      DEFERRED_DESKTOP,
      { outcome: "skip", reason: "muted" },
      { outcome: "skip", reason: "no_active_devices" },
    ])
    expect(sendBatch).toHaveBeenCalledTimes(1)
    // Ineligible m-muted group must NOT trigger listDevicesForUsers; only m-deferred and m-nodev do
    expect(listDevicesForUsers.mock.calls.map((c) => c[1])).toEqual([["u-deferred"], ["u-nodev"]])
    // No-device m-nodev group must NOT trigger WS_DO desktop-active fetch; only m-deferred does
    expect(desktopActiveFetch).toHaveBeenCalledTimes(1)
    expect(JSON.parse(String(desktopActiveFetch.mock.calls[0]?.[1]?.body))).toEqual({
      ids: ["u-deferred"],
    })
  })

  it("does not fan out per-message D1 queries in flushCoalescedRequeues when cross-message batch fell back", async () => {
    const distinctTasks = Array.from({ length: 5 }, (_, i) => makePushTask(`m-fb-coal-${i}`, `u-fb-coal-${i}`))
    const eligBatchSpy = vi
      .spyOn(queries.communityNotificationEligibility, "resolveNotificationEligibilityBatch")
      .mockRejectedValueOnce(new Error("D1 batch overload"))
    const eligSingleSpy = vi
      .spyOn(queries.communityNotificationEligibility, "resolveNotificationEligibilityForUsers")
      .mockImplementation(async (_db, userIds) => new Map(userIds.map((u) => [u, eligible])))
    const devicesSpy = vi
      .spyOn(queries.communityPushDevice, "listActivePushDevicesForUsers")
      .mockImplementation(async (_db, userIds) => new Map(userIds.map((u) => [u, oneIosDevice(u)])))
    const sendBatch = vi.fn<Env["TASK_QUEUE"]["sendBatch"]>()
      .mockResolvedValue({} as Awaited<ReturnType<Env["TASK_QUEUE"]["sendBatch"]>>)
    const runtimeEnv = {
      ...env,
      TASK_QUEUE: { sendBatch },
      WS_DO_WORKER: { fetch: vi.fn(async () => Response.json({ activeUserIds: ["u-fb-coal-0"] })) },
    } as unknown as Env
    const deps = dependencies()
    try {
      const batchCtx = createMobilePushBatchContext({} as never, distinctTasks, undefined, runtimeEnv)
      await expect(processMobilePush({} as never, runtimeEnv, distinctTasks[0]!, deps, batchCtx)).resolves.toEqual(
        DEFERRED_DESKTOP,
      )
      // Only task 0's messageId was queried; untouched messageIds 1..4 must not be queried unboundedly
      expect(eligSingleSpy).toHaveBeenCalledTimes(1)
      expect(eligSingleSpy).toHaveBeenCalledWith({} as never, ["u-fb-coal-0"], "m-fb-coal-0")
      expect(sendBatch).toHaveBeenCalledTimes(1)
    } finally {
      eligBatchSpy.mockRestore()
      eligSingleSpy.mockRestore()
      devicesSpy.mockRestore()
    }
  })

  it("isolates synchronous sendBatch throws per chunk and merges chunk indices for duplicate task refs", async () => {
    const sharedTask = makePushTask("m-sync-throw", "u-0")
    const otherTasks = Array.from({ length: 104 }, (_, i) => makePushTask("m-sync-throw", `u-${i + 1}`))
    // 105 unique tasks + duplicate sharedTask ref at index 105 (chunk 1) -> 106 items: chunk 0 (100) + chunk 1 (6)
    const tasks = [sharedTask, ...otherTasks, sharedTask]
    const sendBatch = vi.fn<Env["TASK_QUEUE"]["sendBatch"]>()
      .mockImplementationOnce(async () => ({}) as Awaited<ReturnType<Env["TASK_QUEUE"]["sendBatch"]>>)
      .mockImplementationOnce(() => {
        throw new Error("sync queue throw on chunk 2")
      })
    const runtimeEnv = {
      TASK_QUEUE: { sendBatch },
      WS_DO_WORKER: {
        fetch: vi.fn(async () => Response.json({
          activeUserIds: Array.from({ length: 105 }, (_, i) => `u-${i}`),
        })),
      },
    } as unknown as Env
    const deps = {
      ...dependencies(),
      resolveEligibility: vi.fn(async (_db: unknown, userIds: readonly string[]) =>
        new Map(userIds.map((id) => [id, eligible])),
      ),
      listDevicesForUsers: vi.fn(async (_db: unknown, userIds: readonly string[]) =>
        new Map(userIds.map((id) => [id, oneIosDevice(id)])),
      ),
    }

    const batchCtx = createMobilePushBatchContext({} as never, tasks, deps, runtimeEnv)
    const settled = await Promise.allSettled(
      [sharedTask, ...otherTasks].map((t) => processMobilePush({} as never, runtimeEnv, t, deps, batchCtx)),
    )

    expect(sendBatch).toHaveBeenCalledTimes(2)
    // sharedTask spans chunk 0 and chunk 1 (merged indices [0, 1]) -> must reject when chunk 1 throws synchronously
    expect(settled[0]!.status).toBe("rejected")
    // u-1..u-99 land exclusively in chunk 0 -> must still succeed despite chunk 1 throwing synchronously
    expect(settled.slice(1, 100).every((r) => r.status === "fulfilled")).toBe(true)
    // u-100..u-104 land in chunk 1 -> must reject
    expect(settled.slice(100).every((r) => r.status === "rejected")).toBe(true)
  })

  it("gates APNs rich_ios and FCM direct_reply_android flags by device capabilities (N-1 safe)", async () => {
    const sendApns = vi.fn(async (_input: unknown) => ({ outcome: "sent" as const }))
    const sendFcm = vi.fn(async (_input: unknown) => ({ outcome: "sent" as const }))
    const runtimeEnv = {
      ...env,
      MEDIA_SIGNING_SECRET: "push-media-signing-secret-32-chars",
      ALOOK_PUBLIC_URL: "https://alook.ai",
    } as Env

    const runWithDevice = async (device: queries.communityPushDevice.ActivePushDevice) => {
      const deps = {
        ...dependencies(),
        buildPayload: buildPushNotificationPayload,
        listDevicesForUsers: vi.fn(async () => new Map([["user-1", [device]]])),
        getTarget: vi.fn(async () => ({
          messageId: "message-1",
          channelId: "channel-1",
          authorId: "usr_alice",
          authorName: "Alice#1234",
          authorAvatarUrl: "/api/community/users/usr_alice/avatar?v=2",
          canDirectReply: true,
          content: "Hello",
          conversationKind: "dm" as const,
          serverName: null,
          channelName: null,
          parentChannelName: null,
          attachments: [],
        })),
        sendApns: sendApns as unknown as NonNullable<Parameters<typeof processMobilePush>[3]>["sendApns"],
        sendFcm: sendFcm as unknown as NonNullable<Parameters<typeof processMobilePush>[3]>["sendFcm"],
      }
      await processMobilePush(
        {} as never,
        runtimeEnv,
        { version: 1, kind: "mobile-push", messageId: "message-1", userId: "user-1" },
        deps,
      )
    }

    // Capable iOS device gets rich: true + signed avatar URL.
    await runWithDevice({
      ...defaultDevices[0]!,
      capabilities: queries.communityPushDevice.PUSH_CAPABILITY_RICH_IOS,
    })
    expect(sendApns).toHaveBeenLastCalledWith(expect.objectContaining({
      rich: true,
      payload: expect.objectContaining({
        rich: expect.objectContaining({
          senderId: "usr_alice",
          senderName: "Alice",
          senderAvatarUrl: expect.stringMatching(/^https:\/\/alook\.ai\/api\/community\/users\/usr_alice\/avatar\?v=2&exp=/),
        }),
      }),
    }))

    // Legacy iOS device (capabilities=0) omits rich flag.
    await runWithDevice({ ...defaultDevices[0]!, capabilities: 0 })
    expect(sendApns.mock.calls[1]?.[0]).not.toHaveProperty("rich")

    // Capable Android device gets directReply: true.
    await runWithDevice({
      ...defaultDevices[1]!,
      capabilities: queries.communityPushDevice.PUSH_CAPABILITY_DIRECT_REPLY_ANDROID,
    })
    expect(sendFcm).toHaveBeenLastCalledWith(expect.objectContaining({ directReply: true }))

    // Legacy Android device (capabilities=0) omits directReply flag.
    await runWithDevice({ ...defaultDevices[1]!, capabilities: 0 })
    expect(sendFcm.mock.calls[1]?.[0]).not.toHaveProperty("directReply")
  })

  it("hides Android canDirectReply on own-bot notifications when Owner-Auth is enabled, keeping human and unprotected chats enabled", async () => {
    const androidDirectReplyDevice = {
      ...defaultDevices[1]!,
      capabilities: queries.communityPushDevice.PUSH_CAPABILITY_DIRECT_REPLY_ANDROID,
    }
    const iosRichDevice = {
      ...defaultDevices[0]!,
      capabilities: queries.communityPushDevice.PUSH_CAPABILITY_RICH_IOS,
    }
    const baseTarget = {
      messageId: "message-1",
      channelId: "channel-1",
      authorId: "bot_1",
      authorName: "Elwira#8700",
      canDirectReply: true,
      content: "Task complete",
      conversationKind: "dm" as const,
      serverName: null,
      channelName: null,
      parentChannelName: null,
      attachments: [],
    }

    const runCase = async (opts: {
      device?: queries.communityPushDevice.ActivePushDevice
      directReplyProtectedOwnerId?: string
      wsFetchImpl: (input: RequestInfo | URL, init?: RequestInit) => Promise<Response>
    }) => {
      const sendFcm = vi.fn(async (_input: unknown) => ({ outcome: "sent" as const }))
      const sendApns = vi.fn(async (_input: unknown) => ({ outcome: "sent" as const }))
      const wsFetch = vi.fn(opts.wsFetchImpl)
      const runtimeEnv = {
        ...env,
        ALOOK_INTERNAL_TOKEN: "internal-tok",
        WS_DO_WORKER: { fetch: wsFetch } as unknown as Fetcher,
      } as Env
      const deps = {
        ...dependencies(),
        buildPayload: buildPushNotificationPayload,
        listDevicesForUsers: vi.fn(async () => new Map([["user-1", [opts.device ?? androidDirectReplyDevice]]])),
        getTarget: vi.fn(async () => ({
          ...baseTarget,
          ...(opts.directReplyProtectedOwnerId
            ? { directReplyProtectedOwnerId: opts.directReplyProtectedOwnerId }
            : {}),
        })),
        sendFcm: sendFcm as unknown as NonNullable<Parameters<typeof processMobilePush>[3]>["sendFcm"],
        sendApns: sendApns as unknown as NonNullable<Parameters<typeof processMobilePush>[3]>["sendApns"],
      }
      await processMobilePush(
        {} as never,
        runtimeEnv,
        { version: 1, kind: "mobile-push", messageId: "message-1", userId: "user-1" },
        deps,
      )
      const inventoryCalls = wsFetch.mock.calls.filter(([u]) => String(u).includes("/owner-security/inventory"))
      const firstFcmCall = sendFcm.mock.calls[0]?.[0] as
        | { payload?: { rich?: { canDirectReply?: boolean } } }
        | undefined
      return {
        inventoryCalls,
        fcmPayload: firstFcmCall?.payload,
      }
    }

    const wsWithInventory = (invRes: () => Response | Promise<Response>) =>
      async (input: RequestInfo | URL) => {
        const url = String(input)
        if (url.includes("/presence/desktop-active")) return Response.json({ activeUserIds: [] })
        if (url.includes("/owner-security/inventory")) return invRes()
        return new Response("not found", { status: 404 })
      }

    // 1. Own bot + Owner-Auth enabled -> canDirectReply suppressed to false.
    const protectedOwnBot = await runCase({
      directReplyProtectedOwnerId: "user-1",
      wsFetchImpl: wsWithInventory(() => Response.json({ inventory: { rootKeyId: "rk_1234567890123456789012" } })),
    })
    expect(protectedOwnBot.inventoryCalls).toHaveLength(1)
    expect(protectedOwnBot.fcmPayload?.rich?.canDirectReply).toBe(false)

    // 2. Own bot + Owner-Auth disabled (rootKeyId null) -> canDirectReply stays true.
    const unprotectedOwnBot = await runCase({
      directReplyProtectedOwnerId: "user-1",
      wsFetchImpl: wsWithInventory(() => Response.json({ inventory: { rootKeyId: null } })),
    })
    expect(unprotectedOwnBot.inventoryCalls).toHaveLength(1)
    expect(unprotectedOwnBot.fcmPayload?.rich?.canDirectReply).toBe(true)

    // 3. Own bot + WS-DO inventory failure or missing/malformed inventory -> fails closed (canDirectReply: false).
    const failedCheckOwnBot = await runCase({
      directReplyProtectedOwnerId: "user-1",
      wsFetchImpl: wsWithInventory(() => new Response("boom", { status: 503 })),
    })
    expect(failedCheckOwnBot.inventoryCalls).toHaveLength(1)
    expect(failedCheckOwnBot.fcmPayload?.rich?.canDirectReply).toBe(false)

    const missingInventoryOwnBot = await runCase({
      directReplyProtectedOwnerId: "user-1",
      wsFetchImpl: wsWithInventory(() => Response.json({})),
    })
    expect(missingInventoryOwnBot.inventoryCalls).toHaveLength(1)
    expect(missingInventoryOwnBot.fcmPayload?.rich?.canDirectReply).toBe(false)

    const arrayInventoryOwnBot = await runCase({
      directReplyProtectedOwnerId: "user-1",
      wsFetchImpl: wsWithInventory(() => Response.json({ inventory: [] })),
    })
    expect(arrayInventoryOwnBot.inventoryCalls).toHaveLength(1)
    expect(arrayInventoryOwnBot.fcmPayload?.rich?.canDirectReply).toBe(false)

    const threwInventoryOwnBot = await runCase({
      directReplyProtectedOwnerId: "user-1",
      wsFetchImpl: wsWithInventory(() => Promise.reject(new Error("network timeout"))),
    })
    expect(threwInventoryOwnBot.inventoryCalls).toHaveLength(1)
    expect(threwInventoryOwnBot.fcmPayload?.rich?.canDirectReply).toBe(false)

    // 4. Another user's bot -> zero inventory check & canDirectReply stays true (zero Hide My Bots leak).
    const foreignBot = await runCase({
      directReplyProtectedOwnerId: "user-other",
      wsFetchImpl: wsWithInventory(() => Response.json({ inventory: { rootKeyId: "rk_1234567890123456789012" } })),
    })
    expect(foreignBot.inventoryCalls).toHaveLength(0)
    expect(foreignBot.fcmPayload?.rich?.canDirectReply).toBe(true)

    // 5. Human message -> zero inventory check & canDirectReply stays true.
    const humanMsg = await runCase({
      wsFetchImpl: wsWithInventory(() => Response.json({ inventory: { rootKeyId: "rk_1234567890123456789012" } })),
    })
    expect(humanMsg.inventoryCalls).toHaveLength(0)
    expect(humanMsg.fcmPayload?.rich?.canDirectReply).toBe(true)

    // 6. iOS-only recipient -> zero inventory check.
    const iosOnly = await runCase({
      device: iosRichDevice,
      directReplyProtectedOwnerId: "user-1",
      wsFetchImpl: wsWithInventory(() => Response.json({ inventory: { rootKeyId: "rk_1234567890123456789012" } })),
    })
    expect(iosOnly.inventoryCalls).toHaveLength(0)

    // 7. New Android APK with direct_reply_signed_android capability keeps canDirectReply=true
    //    AND sets requiresOwnerSig=true + signTarget metadata on protected bot DMs!
    const signedAndroidDevice: queries.communityPushDevice.ActivePushDevice = {
      ...androidDirectReplyDevice,
      capabilities:
        (androidDirectReplyDevice.capabilities ?? 0)
        | queries.communityPushDevice.PUSH_CAPABILITY_DIRECT_REPLY_SIGNED_ANDROID,
    }
    const sendFcmSigned = vi.fn(async (_input: unknown) => ({ outcome: "sent" as const }))
    const wsFetchSigned = vi.fn(
      wsWithInventory(() => Response.json({ inventory: { rootKeyId: "rk_1234567890123456789012" } })),
    )
    const signedEnv = {
      ...env,
      ALOOK_INTERNAL_TOKEN: "internal-tok",
      WS_DO_WORKER: { fetch: wsFetchSigned } as unknown as Fetcher,
    } as Env
    await processMobilePush(
      {} as never,
      signedEnv,
      { version: 1, kind: "mobile-push", messageId: "message-1", userId: "user-1" },
      {
        ...dependencies(),
        buildPayload: buildPushNotificationPayload,
        listDevicesForUsers: vi.fn(async () => new Map([["user-1", [signedAndroidDevice]]])),
        getTarget: vi.fn(async () => ({
          ...baseTarget,
          directReplyProtectedOwnerId: "user-1",
          directReplySignTarget: {
            conversationKind: "dm_thread" as const,
            dmRecipientHandle: "elwira#8700",
            threadRootSeq: 42,
          },
        })),
        sendFcm: sendFcmSigned as unknown as NonNullable<Parameters<typeof processMobilePush>[3]>["sendFcm"],
      },
    )
    const signedPayload = (sendFcmSigned.mock.calls[0]?.[0] as {
      payload?: {
        rich?: {
          canDirectReply?: boolean
          requiresOwnerSig?: boolean
          directReplySignTarget?: {
            conversationKind?: string
            dmRecipientHandle?: string
            threadRootSeq?: number
          }
        }
      }
    })?.payload
    expect(signedPayload?.rich?.canDirectReply).toBe(true)
    expect(signedPayload?.rich?.requiresOwnerSig).toBe(true)
    expect(signedPayload?.rich?.directReplySignTarget).toEqual({
      conversationKind: "dm_thread",
      dmRecipientHandle: "elwira#8700",
      threadRootSeq: 42,
    })

    // 8. Pure-owned-bot group_dm (no directReplySignTarget) stays suppressed even on new APK (P0-1).
    const sendFcmGroup = vi.fn(async (_input: unknown) => ({ outcome: "sent" as const }))
    await processMobilePush(
      {} as never,
      signedEnv,
      { version: 1, kind: "mobile-push", messageId: "message-2", userId: "user-1" },
      {
        ...dependencies(),
        buildPayload: buildPushNotificationPayload,
        listDevicesForUsers: vi.fn(async () => new Map([["user-1", [signedAndroidDevice]]])),
        getTarget: vi.fn(async () => ({
          ...baseTarget,
          messageId: "message-2",
          conversationKind: "group_dm" as const,
          directReplyProtectedOwnerId: "user-1",
          directReplySignTarget: undefined,
        })),
        sendFcm: sendFcmGroup as unknown as NonNullable<Parameters<typeof processMobilePush>[3]>["sendFcm"],
      },
    )
    const groupPayload = (sendFcmGroup.mock.calls[0]?.[0] as {
      payload?: { rich?: { canDirectReply?: boolean; requiresOwnerSig?: boolean } }
    })?.payload
    expect(groupPayload?.rich?.canDirectReply).toBe(false)
    expect(groupPayload?.rich?.requiresOwnerSig).toBeUndefined()
  })
})
