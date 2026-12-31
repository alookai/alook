import { BUSINESS_SCHEMA_VERSION, COMMUNITY_CONTRACT_HEADER } from "@alook/shared"
import { SESSION_ACCOUNT_HEADER } from "@/lib/session-account"
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import {
  ackMobileSystemNotificationActivation,
  acknowledgeMobileSystemNotificationRegistration,
  checkMobileSystemNotificationPermission,
  classifyMobilePushPeekError,
  clearMobileDirectReplyToken,
  clearMobileSystemNotificationsForViewer,
  clearPendingMobileSystemNotificationUnregistration,
  createMobileSystemNotificationActivationController,
  createMobileSystemNotificationRegistrationController,
  deleteMobileSystemNotificationRegistration,
  dismissMobileSystemNotification,
  dismissMobileSystemNotificationConversation,
  listenMobileSystemNotificationSignals,
  mobileSystemNotificationCapabilitiesStore,
  parseMobileSystemNotificationActivation,
  parseMobileSystemNotificationPermission,
  parseMobileSystemNotificationRegistration,
  peekMobileSystemNotificationActivation,
  postMobileLiveActivityToken,
  postMobileSystemNotificationRegistration,
  queuePendingMobileSystemNotificationUnregistration,
  readPendingMobileSystemNotificationUnregistration,
  requestMobileSystemNotificationPermission,
  resetMobileLiveActivityTokenSyncCache,
  resetMobileSystemNotificationLegacyModeForTests,
  mobileSystemNotificationHref,
  resumeMobileSystemNotificationRegistration,
  snapshotMobileSystemNotificationRegistration,
  suspendMobileSystemNotificationRegistration,
  type MobileSystemNotificationRegistration,
  type MobileSystemNotificationRegistrationDeps,
  unregisterCurrentMobileSystemNotification,
  withMobilePushInstallationHeader,
} from "./mobile-system-notification"

const nativeMocks = vi.hoisted(() => ({
  tauri: true,
  mobile: true,
  invoke: vi.fn(),
}))
vi.mock("@alook/shared", async () => {
  const actual = await vi.importActual<typeof import("@alook/shared")>("@alook/shared")
  return {
    ...actual,
    isTauri: () => nativeMocks.tauri,
    isMobile: () => nativeMocks.mobile,
    tauriInvoke: nativeMocks.invoke,
  }
})

const installationId = "123e4567-e89b-42d3-a456-426614174000"
const notificationId = "4f3bb3fd-5d7f-4a26-8e0e-3ddd1154f71e"
const token0 = "token-00000000000"
const token1 = "token-11111111111"
const token2 = "token-22222222222"

beforeEach(() => {
  nativeMocks.tauri = true
  nativeMocks.mobile = true
  nativeMocks.invoke.mockReset()
  resetMobileSystemNotificationLegacyModeForTests()
})

afterEach(() => {
  resetMobileSystemNotificationLegacyModeForTests()
  vi.unstubAllGlobals()
})

function snapshot(
  overrides: Partial<MobileSystemNotificationRegistration> = {},
): MobileSystemNotificationRegistration {
  return {
    installationId,
    platform: "ios",
    providerEnvironment: "sandbox",
    providerToken: token0,
    appVersion: "0.1.36",
    ...overrides,
  }
}

function registrationDeps(
  overrides: Partial<MobileSystemNotificationRegistrationDeps> = {},
): MobileSystemNotificationRegistrationDeps {
  return {
    checkPermission: vi.fn(async () => "granted" as const),
    requestPermission: vi.fn(async () => "granted" as const),
    snapshot: vi.fn(async () => snapshot()),
    register: vi.fn(async () => undefined),
    acknowledge: vi.fn(async () => undefined),
    unregister: vi.fn(async () => undefined),
    ...overrides,
  }
}

describe("mobile notification native value parsing", () => {
  it("accepts only exact permission and registration shapes", () => {
    expect(parseMobileSystemNotificationPermission({ permissionState: "granted" })).toBe("granted")
    expect(parseMobileSystemNotificationPermission({ permissionState: "granted", token: token0 })).toBeNull()
    expect(parseMobileSystemNotificationPermission({ permissionState: "unknown" })).toBeNull()

    const value = {
      installationId,
      platform: "ios",
      providerEnvironment: "sandbox",
      providerToken: token0,
      previousProviderToken: token1,
      appVersion: "0.1.36",
    }
    expect(parseMobileSystemNotificationRegistration(value)).toEqual(value)
    expect(parseMobileSystemNotificationRegistration({ ...value, secret: token2 })).toBeNull()
    expect(parseMobileSystemNotificationRegistration({
      ...value,
      platform: "android",
      providerEnvironment: "sandbox",
    })).toBeNull()
    expect(parseMobileSystemNotificationRegistration({
      ...value,
      previousProviderToken: token0,
    })).toBeNull()
  })

  it("accepts only the flat allowlisted activation with optional viewer identity, serverId, and seq", () => {
    const activation = { notificationId, messageId: "message_1", targetId: "channel_1" }
    expect(parseMobileSystemNotificationActivation(activation)).toEqual(activation)
    expect(parseMobileSystemNotificationActivation({ ...activation, seq: 42 })).toEqual({
      ...activation,
      seq: 42,
    })
    expect(parseMobileSystemNotificationActivation({ ...activation, seq: "42" })).toEqual({
      ...activation,
      seq: 42,
    })
    expect(parseMobileSystemNotificationActivation({ ...activation, seq: 0 })).toBeNull()
    expect(parseMobileSystemNotificationActivation({ ...activation, seq: "not-a-seq" })).toBeNull()
    expect(parseMobileSystemNotificationActivation({ ...activation, viewerUserId: "viewer_1" })).toEqual({
      ...activation,
      viewerUserId: "viewer_1",
    })
    expect(parseMobileSystemNotificationActivation({ ...activation, viewerUserId: "../viewer" })).toBeNull()
    expect(parseMobileSystemNotificationActivation({
      ...activation,
      serverId: "server_1",
      seq: 7,
      viewerUserId: "viewer_1",
    })).toEqual({
      ...activation,
      serverId: "server_1",
      seq: 7,
      viewerUserId: "viewer_1",
    })
    expect(parseMobileSystemNotificationActivation({
      ...activation,
      serverId: null,
      seq: null,
    })).toEqual(activation)
    expect(parseMobileSystemNotificationActivation({
      ...activation,
      targetKind: "dm",
      seq: 9,
    })).toEqual({
      ...activation,
      targetKind: "dm",
      seq: 9,
    })
    expect(parseMobileSystemNotificationActivation({
      ...activation,
      targetKind: "server",
      serverId: "server_1",
      seq: 9,
    })).toEqual({
      ...activation,
      targetKind: "server",
      serverId: "server_1",
      seq: 9,
    })
    expect(parseMobileSystemNotificationActivation({
      ...activation,
      targetKind: null,
    })).toEqual(activation)
    expect(parseMobileSystemNotificationActivation({
      ...activation,
      targetKind: "dm",
      serverId: "server_1",
    })).toBeNull()
    expect(parseMobileSystemNotificationActivation({ ...activation, targetKind: "channel" })).toBeNull()
    expect(parseMobileSystemNotificationActivation({ ...activation, targetKind: 123 })).toBeNull()
    expect(parseMobileSystemNotificationActivation({ ...activation, serverId: "../server" })).toBeNull()
    expect(parseMobileSystemNotificationActivation({ ...activation, serverId: "" })).toBeNull()
    expect(parseMobileSystemNotificationActivation({ ...activation, serverId: 123 })).toBeNull()
    expect(parseMobileSystemNotificationActivation({ ...activation, extra: "unexpected" })).toBeNull()
    expect(parseMobileSystemNotificationActivation({ ...activation, messageId: "../message" })).toBeNull()
    expect(parseMobileSystemNotificationActivation({ ...activation, notificationId: "bad" })).toBeNull()
  })
})

describe("mobile notification native adapter", () => {
  const nativeSnapshot = {
    installationId,
    platform: "ios",
    providerEnvironment: "sandbox",
    providerToken: token0,
    previousProviderToken: null,
    appVersion: null,
  }

  it("validates permission, snapshot, acknowledgement, and activation results", async () => {
    nativeMocks.invoke
      .mockResolvedValueOnce({ permissionState: "granted" })
      .mockResolvedValueOnce({ permissionState: "prompt" })
      .mockResolvedValueOnce({ permissionState: "unknown" })
      .mockResolvedValueOnce(nativeSnapshot)
      .mockResolvedValueOnce({ ...nativeSnapshot, secret: true })
      .mockResolvedValueOnce(undefined)
      .mockResolvedValueOnce(null)
      .mockResolvedValueOnce({ notificationId, messageId: "message_1", targetId: "channel_1" })
      .mockResolvedValueOnce({ notificationId: "invalid", messageId: "message_1", targetId: "channel_1" })

    await expect(checkMobileSystemNotificationPermission()).resolves.toBe("granted")
    await expect(requestMobileSystemNotificationPermission()).resolves.toBe("prompt")
    await expect(checkMobileSystemNotificationPermission()).rejects.toThrow("invalid_native_response")
    await expect(snapshotMobileSystemNotificationRegistration()).resolves.toEqual({
      installationId,
      platform: "ios",
      providerEnvironment: "sandbox",
      providerToken: token0,
    })
    await expect(snapshotMobileSystemNotificationRegistration()).rejects.toThrow("invalid_native_response")

    await expect(acknowledgeMobileSystemNotificationRegistration(token0)).resolves.toBeUndefined()
    expect(nativeMocks.invoke).toHaveBeenNthCalledWith(
      6,
      "mobile_system_notification_acknowledge_registration",
      { providerToken: token0 },
    )
    await expect(acknowledgeMobileSystemNotificationRegistration("short")).rejects.toThrow(
      "invalid_provider_token",
    )

    await expect(peekMobileSystemNotificationActivation()).resolves.toBeNull()
    await expect(peekMobileSystemNotificationActivation()).resolves.toEqual({
      notificationId,
      messageId: "message_1",
      targetId: "channel_1",
    })
    await expect(peekMobileSystemNotificationActivation()).rejects.toThrow("invalid_native_response")

    nativeMocks.invoke.mockResolvedValueOnce(undefined)
    await expect(ackMobileSystemNotificationActivation(notificationId)).resolves.toBeUndefined()
    expect(nativeMocks.invoke).toHaveBeenLastCalledWith(
      "mobile_system_notification_ack_activation",
      { notificationId },
    )
    await expect(ackMobileSystemNotificationActivation("bad")).rejects.toThrow("invalid_notification_id")

    nativeMocks.invoke.mockResolvedValueOnce(undefined)
    await expect(clearMobileSystemNotificationsForViewer("viewer_1")).resolves.toBeUndefined()
    expect(nativeMocks.invoke).toHaveBeenLastCalledWith(
      "mobile_system_notification_clear_viewer",
      { viewerUserId: "viewer_1" },
    )
    await expect(clearMobileSystemNotificationsForViewer("../viewer")).rejects.toThrow("invalid_viewer_user_id")

    nativeMocks.invoke.mockResolvedValueOnce(undefined)
    await expect(dismissMobileSystemNotification(notificationId)).resolves.toBeUndefined()
    expect(nativeMocks.invoke).toHaveBeenLastCalledWith(
      "mobile_system_notification_dismiss",
      { notificationId },
    )
    await expect(dismissMobileSystemNotification("bad")).rejects.toThrow("invalid_notification_id")

    nativeMocks.invoke.mockResolvedValueOnce(undefined)
    await expect(
      dismissMobileSystemNotificationConversation("viewer_1", "channel_1"),
    ).resolves.toBeUndefined()
    expect(nativeMocks.invoke).toHaveBeenLastCalledWith(
      "mobile_system_notification_dismiss_conversation",
      { viewerUserId: "viewer_1", targetId: "channel_1" },
    )
    await expect(
      dismissMobileSystemNotificationConversation("viewer_1", "../channel"),
    ).rejects.toThrow("invalid_target_id")
    await expect(
      dismissMobileSystemNotificationConversation("../viewer", "channel_1"),
    ).rejects.toThrow("invalid_viewer_user_id")
  })

  it("bridges native signals and swallows unlisten failures", async () => {
    class Channel {
      onmessage = (_value: unknown) => undefined
    }
    vi.stubGlobal("window", { __TAURI__: { core: { Channel } } })
    nativeMocks.invoke
      .mockResolvedValueOnce(7)
      .mockRejectedValueOnce(new Error("already stopped"))
    const ready = vi.fn()

    const stop = await listenMobileSystemNotificationSignals(ready)
    const channel = nativeMocks.invoke.mock.calls[0]?.[1]?.channel as Channel
    expect(nativeMocks.invoke).toHaveBeenNthCalledWith(
      1,
      "mobile_system_notification_listen",
      { channel },
    )
    channel.onmessage({})
    expect(ready).toHaveBeenCalledOnce()
    stop()
    expect(nativeMocks.invoke).toHaveBeenNthCalledWith(
      2,
      "mobile_system_notification_unlisten",
      { registrationId: 7 },
    )
    await Promise.resolve()
  })

  it("rejects missing native channels and invalid listener registrations", async () => {
    vi.stubGlobal("window", {})
    await expect(listenMobileSystemNotificationSignals(vi.fn())).rejects.toThrow(
      "native_bridge_unavailable",
    )

    class Channel {
      onmessage = (_value: unknown) => undefined
    }
    vi.stubGlobal("window", { __TAURI__: { core: { Channel } } })
    nativeMocks.invoke.mockResolvedValue(-1)
    await expect(listenMobileSystemNotificationSignals(vi.fn())).rejects.toThrow(
      "invalid_native_response",
    )
  })

  it("unregisters the current installation only on a mobile Tauri runtime", async () => {
    const fetchImpl = vi.fn(async () => new Response(null, { status: 204 }))

    nativeMocks.tauri = false
    await unregisterCurrentMobileSystemNotification(fetchImpl)
    nativeMocks.tauri = true
    nativeMocks.mobile = false
    await unregisterCurrentMobileSystemNotification(fetchImpl)
    expect(nativeMocks.invoke).not.toHaveBeenCalled()
    expect(fetchImpl).not.toHaveBeenCalled()

    nativeMocks.mobile = true
    nativeMocks.invoke.mockResolvedValue(nativeSnapshot)
    await expect(unregisterCurrentMobileSystemNotification(fetchImpl, { accountId: "user-a" })).resolves.toBe(installationId)
    expect(nativeMocks.invoke).toHaveBeenCalledWith("mobile_system_notification_snapshot")
    expect(fetchImpl).toHaveBeenCalledWith(
      `/api/community/notifications/devices/${installationId}`,
      {
        method: "DELETE",
        cache: "no-store",
        credentials: "same-origin",
        signal: undefined,
        headers: {
          [COMMUNITY_CONTRACT_HEADER]: String(BUSINESS_SCHEMA_VERSION),
          [SESSION_ACCOUNT_HEADER]: "user-a",
          "Content-Type": "application/json",
        },
        body: JSON.stringify({ providerToken: token0 }),
      },
    )
  })

  it("persists a durable pending unregistration marker when logout unregistration fails and clears it on success", async () => {
    const store = new Map<string, string>()
    vi.stubGlobal("window", {
      localStorage: {
        getItem: (key: string) => store.get(key) ?? null,
        setItem: (key: string, value: string) => { store.set(key, value) },
        removeItem: (key: string) => { store.delete(key) },
      },
    })
    nativeMocks.invoke.mockResolvedValue(nativeSnapshot)
    const failingFetch = vi.fn(async () => new Response(null, { status: 503 }))
    await expect(unregisterCurrentMobileSystemNotification(failingFetch, { accountId: "user-a" })).rejects.toThrow("unregistration_failed")
    expect(readPendingMobileSystemNotificationUnregistration()).toMatchObject({ installationId })
    // Plaintext tokens are never persisted in localStorage
    expect([...store.values()].join("")).not.toContain(token0)

    const succeedingFetch = vi.fn(async () => new Response(null, { status: 204 }))
    await expect(unregisterCurrentMobileSystemNotification(succeedingFetch, { accountId: "user-a" })).resolves.toBe(installationId)
    expect(readPendingMobileSystemNotificationUnregistration()).toBeNull()
  })
})

describe("mobile notification HTTP adapter", () => {
  it("uses the global fetch implementation for every default adapter entry", async () => {
    const fetchImpl = vi.fn()
      .mockResolvedValueOnce(new Response(null, { status: 204 }))
      .mockResolvedValueOnce(new Response(null, { status: 204 }))
      .mockResolvedValueOnce(new Response(null, { status: 204 }))
      .mockResolvedValueOnce(new Response(JSON.stringify({
        messages: [{ id: "message_1", seq: 9 }],
        surfaceReceipt: { channelId: "channel_1", surfaceKind: "dm" },
      })))
    vi.stubGlobal("fetch", fetchImpl)

    await postMobileSystemNotificationRegistration(snapshot())
    await deleteMobileSystemNotificationRegistration(installationId)
    nativeMocks.invoke.mockResolvedValue({
      ...snapshot(),
      previousProviderToken: null,
    })
    await unregisterCurrentMobileSystemNotification()

    expect(fetchImpl.mock.calls.map(([url]) => url)).toEqual([
      "/api/community/notifications/devices",
      `/api/community/notifications/devices/${installationId}`,
      `/api/community/notifications/devices/${installationId}`,
    ])
  })

  it("posts the exact registration with same-origin cookies", async () => {
    const fetchImpl = vi.fn(async (_url: RequestInfo | URL, _init?: RequestInit) =>
      new Response(JSON.stringify({ device: {} }), { status: 200 }))
    await postMobileSystemNotificationRegistration(snapshot({ previousProviderToken: token1 }), fetchImpl, { accountId: "user-a" })
    expect(fetchImpl).toHaveBeenCalledOnce()
    const [url, init] = fetchImpl.mock.calls[0]
    expect(url).toBe("/api/community/notifications/devices")
    expect(init).toMatchObject({
      method: "POST",
      credentials: "same-origin",
      headers: {
        "Content-Type": "application/json",
        [COMMUNITY_CONTRACT_HEADER]: String(BUSINESS_SCHEMA_VERSION),
        [SESSION_ACCOUNT_HEADER]: "user-a",
      },
    })
    expect(JSON.parse(String(init?.body))).toEqual({
      installationId,
      platform: "ios",
      providerEnvironment: "sandbox",
      providerToken: token0,
      previousProviderToken: token1,
      appVersion: "0.1.36",
    })
  })

  it("deletes the encoded installation and rejects failed responses", async () => {
    const fetchImpl = vi.fn(async () => new Response(null, { status: 204 }))
    await deleteMobileSystemNotificationRegistration(installationId, fetchImpl)
    expect(fetchImpl).toHaveBeenCalledWith(
      `/api/community/notifications/devices/${installationId}`,
      {
        method: "DELETE", cache: "no-store", credentials: "same-origin", signal: undefined,
        headers: { [COMMUNITY_CONTRACT_HEADER]: String(BUSINESS_SCHEMA_VERSION) },
      },
    )

    await expect(postMobileSystemNotificationRegistration(
      snapshot(),
      vi.fn(async () => new Response(null, { status: 409 })),
    )).rejects.toThrow("registration_failed")
  })

  it("orders logout deletion after an active POST and suppresses later registration", async () => {
    const calls: string[] = []
    let releasePost: () => void = () => {}
    const blockedPost = new Promise<void>((resolve) => { releasePost = resolve })
    const post = postMobileSystemNotificationRegistration(snapshot(), async () => {
      calls.push("post:start")
      await blockedPost
      calls.push("post:end")
      return new Response(null, { status: 204 })
    })
    await vi.waitFor(() => expect(calls).toEqual(["post:start"]))

    suspendMobileSystemNotificationRegistration()
    const remove = deleteMobileSystemNotificationRegistration(installationId, async () => {
      calls.push("delete")
      return new Response(null, { status: 204 })
    })
    releasePost()
    await Promise.all([post, remove])
    expect(calls).toEqual(["post:start", "post:end", "delete"])

    const suppressedFetch = vi.fn()
    await expect(postMobileSystemNotificationRegistration(
      snapshot(),
      suppressedFetch,
    )).rejects.toThrow("registration_suspended")
    expect(suppressedFetch).not.toHaveBeenCalled()
    resumeMobileSystemNotificationRegistration()
  })
})

describe("mobile notification registration controller", () => {
  it("requests permission once, posts, then acknowledges the exact sent token", async () => {
    const calls: string[] = []
    const deps = registrationDeps({
      checkPermission: vi.fn(async () => {
        calls.push("check")
        return "prompt" as const
      }),
      requestPermission: vi.fn(async () => {
        calls.push("request")
        return "granted" as const
      }),
      snapshot: vi.fn(async () => { calls.push("snapshot"); return snapshot() }),
      register: vi.fn(async () => { calls.push("post") }),
      acknowledge: vi.fn(async (token) => { calls.push(`ack:${token}`) }),
    })
    const controller = createMobileSystemNotificationRegistrationController(deps)
    await controller.sync(true)
    expect(calls).toEqual(["check", "request", "snapshot", "post", `ack:${token0}`])
  })

  it("disables a denied installation with token proof and waits for a native signal when no token exists", async () => {
    const denied = registrationDeps({
      checkPermission: vi.fn(async () => "denied" as const),
    })
    await createMobileSystemNotificationRegistrationController(denied).sync(true)
    expect(denied.unregister).toHaveBeenCalledWith(installationId, { providerToken: token0 })
    expect(denied.register).not.toHaveBeenCalled()

    const tokenless = registrationDeps({
      snapshot: vi.fn(async () => snapshot({ providerToken: undefined })),
    })
    await createMobileSystemNotificationRegistrationController(tokenless).sync()
    expect(tokenless.register).not.toHaveBeenCalled()
  })

  it("drains a pending offline unregistration before checking permission or registering a new account", async () => {
    const store = new Map<string, string>()
    vi.stubGlobal("window", {
      localStorage: {
        getItem: (key: string) => store.get(key) ?? null,
        setItem: (key: string, value: string) => { store.set(key, value) },
        removeItem: (key: string) => { store.delete(key) },
      },
    })
    queuePendingMobileSystemNotificationUnregistration(installationId)
    expect(readPendingMobileSystemNotificationUnregistration()).toMatchObject({ installationId })

    const calls: string[] = []
    const deps = registrationDeps({
      checkPermission: vi.fn(async () => {
        calls.push("check")
        return "prompt" as const
      }),
      snapshot: vi.fn(async () => { calls.push("snapshot"); return snapshot({ previousProviderToken: token1 }) }),
      unregister: vi.fn(async (_id, proof) => { calls.push(`unregister:${proof?.providerToken}:${proof?.previousProviderToken}`) }),
      readPendingUnregistration: readPendingMobileSystemNotificationUnregistration,
      clearPendingUnregistration: clearPendingMobileSystemNotificationUnregistration,
    })
    await createMobileSystemNotificationRegistrationController(deps).sync(false)
    expect(calls).toEqual(["snapshot", `unregister:${token0}:${token1}`, "check"])
    expect(readPendingMobileSystemNotificationUnregistration()).toBeNull()
    expect(deps.register).not.toHaveBeenCalled()
  })

  it("serializes concurrent signals and coalesces them into one rerun", async () => {
    let release: () => void = () => {}
    const blocked = new Promise<void>((resolve) => { release = resolve })
    let concurrent = 0
    let peak = 0
    const deps = registrationDeps({
      register: vi.fn(async () => {
        concurrent += 1
        peak = Math.max(peak, concurrent)
        await blocked
        concurrent -= 1
      }),
    })
    const controller = createMobileSystemNotificationRegistrationController(deps)
    const first = controller.sync()
    await vi.waitFor(() => expect(deps.register).toHaveBeenCalledOnce())
    const second = controller.sync()
    const third = controller.sync()
    expect(second).toBe(first)
    expect(third).toBe(first)
    release()
    await first
    expect(deps.register).toHaveBeenCalledTimes(2)
    expect(peak).toBe(1)
  })

  it("retains the last acknowledged token across failed rotations", async () => {
    let currentToken = token0
    let acknowledgedToken: string | undefined
    const posted: MobileSystemNotificationRegistration[] = []
    const deps = registrationDeps({
      snapshot: vi.fn(async () => snapshot({
        providerToken: currentToken,
        previousProviderToken: acknowledgedToken === currentToken ? undefined : acknowledgedToken,
      })),
      register: vi.fn(async (value) => {
        posted.push(value)
        if (value.providerToken === token1) throw new Error("offline")
      }),
      acknowledge: vi.fn(async (token) => {
        if (token !== currentToken) throw new Error("stale")
        acknowledgedToken = token
      }),
    })
    const controller = createMobileSystemNotificationRegistrationController(deps)
    await controller.sync()
    currentToken = token1
    await controller.sync()
    expect(acknowledgedToken).toBe(token0)
    currentToken = token2
    await controller.sync()
    expect(posted.map(({ providerToken, previousProviderToken }) => ({
      providerToken,
      previousProviderToken,
    }))).toEqual([
      { providerToken: token0, previousProviderToken: undefined },
      { providerToken: token1, previousProviderToken: token0 },
      { providerToken: token2, previousProviderToken: token0 },
    ])
    expect(acknowledgedToken).toBe(token2)
  })

  it("leaves failed work unacknowledged until the next signal and stays retired after disposal", async () => {
    const deps = registrationDeps({
      register: vi.fn().mockRejectedValueOnce(new Error("offline")).mockResolvedValue(undefined),
    })
    const controller = createMobileSystemNotificationRegistrationController(deps)
    await controller.sync(true)
    expect(deps.register).toHaveBeenCalledOnce()
    expect(deps.acknowledge).not.toHaveBeenCalled()
    await controller.sync()
    expect(deps.register).toHaveBeenCalledTimes(2)
    expect(deps.acknowledge).toHaveBeenCalledExactlyOnceWith(token0)
    controller.dispose()
    await controller.sync()
    expect(deps.register).toHaveBeenCalledTimes(2)

    const disposableDeps = registrationDeps({
      checkPermission: vi.fn(async () => { throw new Error("offline") }),
    })
    const disposable = createMobileSystemNotificationRegistrationController(disposableDeps)
    disposable.dispose()
    await disposable.sync()
    expect(disposableDeps.checkPermission).not.toHaveBeenCalled()
  })

  it("preserves an interactive prompt when an active run fails before its rerun", async () => {
    let rejectFirst: (error: Error) => void = () => {}
    const firstCheck = new Promise<never>((_resolve, reject) => { rejectFirst = reject })
    const deps = registrationDeps({
      checkPermission: vi.fn()
        .mockReturnValueOnce(firstCheck)
        .mockResolvedValueOnce("prompt"),
    })
    const controller = createMobileSystemNotificationRegistrationController(deps)

    const first = controller.sync(true)
    await vi.waitFor(() => expect(deps.checkPermission).toHaveBeenCalledOnce())
    expect(controller.sync()).toBe(first)
    rejectFirst(new Error("offline"))
    await first

    expect(deps.requestPermission).toHaveBeenCalledOnce()
    expect(deps.register).toHaveBeenCalledOnce()
  })
})

describe("mobile notification activation", () => {
  const activation = { notificationId, messageId: "message_1", targetId: "channel_1", viewerUserId: "viewer_1" }
  it.each(["cold", "resume"])("starts the ordinary message page immediately on %s activation and acknowledges after navigation", async (phase) => {
    const fetchImpl = vi.fn(() => new Promise<Response>(() => undefined))
    vi.stubGlobal("fetch", fetchImpl)
    const peek = vi.fn()
    if (phase === "resume") peek.mockResolvedValueOnce(null)
    peek.mockResolvedValueOnce(activation).mockResolvedValueOnce(null)
    const ack = vi.fn(async () => undefined)
    const navigate = vi.fn()
    const queueDismiss = vi.fn()
    const controller = createMobileSystemNotificationActivationController({
      peek,
      ack,
      expectedViewerUserId: "viewer_1",
      queueDismiss,
      navigate,
    })
    if (phase === "resume") await controller.drain()
    await controller.drain()
    expect(navigate).toHaveBeenCalledExactlyOnceWith("/c/messages/message_1")
    expect(queueDismiss).toHaveBeenCalledExactlyOnceWith(notificationId, "/c/messages/message_1", "channel_1")
    expect(ack).toHaveBeenCalledExactlyOnceWith(notificationId)
    expect(fetchImpl).not.toHaveBeenCalled()
    expect(mobileSystemNotificationHref(activation)).toBe("/c/messages/message_1")
  })
  it("discards and acknowledges cross-account activations without navigating", async () => {
    const peek = vi.fn().mockResolvedValueOnce({ ...activation, viewerUserId: "other_viewer" }).mockResolvedValueOnce(null)
    const ack = vi.fn(async () => undefined)
    const navigate = vi.fn()
    const queueDismiss = vi.fn()
    const controller = createMobileSystemNotificationActivationController({
      peek,
      ack,
      expectedViewerUserId: "viewer_1",
      queueDismiss,
      navigate,
    })
    await controller.drain()
    expect(navigate).not.toHaveBeenCalled()
    expect(queueDismiss).not.toHaveBeenCalled()
    expect(ack).toHaveBeenCalledExactlyOnceWith(notificationId)
  })
  it("preserves navigation on storage failure and ignores unavailable native reads", async () => {
    const navigate = vi.fn()
    const controller = createMobileSystemNotificationActivationController({
      peek: vi.fn().mockResolvedValueOnce(activation).mockRejectedValueOnce(new Error("native unavailable")),
      queueDismiss: () => { throw new Error("blocked") }, navigate,
    })
    await controller.drain()
    await controller.drain()
    expect(navigate).toHaveBeenCalledExactlyOnceWith("/c/messages/message_1")
  })
  it("drains a new signal after an active peek and ignores a result after disposal", async () => {
    let resolve!: (value: typeof activation | null) => void
    const pending = new Promise<typeof activation | null>((done) => { resolve = done })
    const peek = vi.fn().mockReturnValueOnce(pending).mockResolvedValueOnce(activation)
    const navigate = vi.fn()
    const controller = createMobileSystemNotificationActivationController({ peek, navigate, queueDismiss: vi.fn() })
    const first = controller.drain()
    await controller.drain()
    resolve(null)
    await first
    expect(peek).toHaveBeenCalledTimes(2)
    expect(navigate).toHaveBeenCalledOnce()
    peek.mockReturnValueOnce(pending)
    controller.dispose()
    await controller.drain()
    expect(peek).toHaveBeenCalledTimes(2)
  })

  it("caches installationId from registration snapshots and attaches X-Alook-Push-Installation-Id on mobile Tauri only", async () => {
    nativeMocks.tauri = true
    nativeMocks.mobile = true
    nativeMocks.invoke.mockResolvedValueOnce({
      installationId,
      platform: "ios",
      providerEnvironment: "sandbox",
      providerToken: token0,
      previousProviderToken: null,
      appVersion: null,
    })
    await snapshotMobileSystemNotificationRegistration()

    const withHeader = withMobilePushInstallationHeader({ headers: { "X-Custom": "1" } })
    expect(new Headers(withHeader?.headers).get("X-Alook-Push-Installation-Id")).toBe(installationId)
    expect(new Headers(withHeader?.headers).get("X-Custom")).toBe("1")

    const preserved = withMobilePushInstallationHeader({
      headers: { "X-Alook-Push-Installation-Id": "override-id" },
    })
    expect(new Headers(preserved?.headers).get("X-Alook-Push-Installation-Id")).toBe("override-id")

    nativeMocks.mobile = false
    const desktopOpts = { headers: { "X-Custom": "2" } }
    expect(withMobilePushInstallationHeader(desktopOpts)).toBe(desktopOpts)
  })

  it("parses optional deepLinkPath fail-closed and preserves N-1 activation compatibility", () => {
    const base = { notificationId, messageId: "msg_1", targetId: "ch_1" }
    expect(parseMobileSystemNotificationActivation(base)).toEqual(base)
    expect(
      parseMobileSystemNotificationActivation({ ...base, deepLinkPath: "/c/me/bots" }),
    ).toEqual({ ...base, deepLinkPath: "/c/me/bots" })
    expect(
      parseMobileSystemNotificationActivation({
        ...base,
        deepLinkPath: "/c/channels/srv_1/ch_1?seq=42",
      }),
    ).toEqual({ ...base, deepLinkPath: "/c/channels/srv_1/ch_1?seq=42" })
    expect(
      mobileSystemNotificationHref({ ...base, deepLinkPath: "/c/me/bots" }),
    ).toBe("/c/me/bots")

    for (const badPath of [
      "//evil.example/c/me/bots",
      "https://evil.example/c/me/bots",
      "javascript:alert(1)",
      "/c/me/../admin",
      "/c/me/bots?foo=bar",
      "/c/me/bots\n",
      "/c/me/bots extra",
      "/settings/account",
      "",
    ]) {
      expect(
        parseMobileSystemNotificationActivation({ ...base, deepLinkPath: badPath }),
      ).toBeNull()
    }
  })

  it("parses additive registration capabilities, Live Activity tokens, and updates capability store", async () => {
    const laStart = "a".repeat(64)
    const laPush = "b".repeat(128)
    const raw = {
      installationId,
      platform: "ios",
      providerEnvironment: "production",
      providerToken: token0,
      previousProviderToken: null,
      appVersion: "26.12.2903",
      capabilities: ["rich_ios", "live_activity_ios", "rich_ios"],
      liveActivityStartToken: laStart,
      liveActivityPushToken: laPush,
      promotedNotificationsEnabled: true,
    }
    expect(parseMobileSystemNotificationRegistration(raw)).toEqual({
      installationId,
      platform: "ios",
      providerEnvironment: "production",
      providerToken: token0,
      appVersion: "26.12.2903",
      capabilities: ["rich_ios", "live_activity_ios"],
      liveActivityStartToken: laStart,
      liveActivityPushToken: laPush,
      promotedNotificationsEnabled: true,
    })

    // Null LA tokens are preserved for explicit clear; invalid values fail closed.
    expect(
      parseMobileSystemNotificationRegistration({
        ...raw,
        liveActivityStartToken: null,
        liveActivityPushToken: null,
      }),
    ).toMatchObject({ liveActivityStartToken: null, liveActivityPushToken: null })
    expect(
      parseMobileSystemNotificationRegistration({ ...raw, capabilities: ["unknown_flag"] }),
    ).toBeNull()
    expect(
      parseMobileSystemNotificationRegistration({ ...raw, liveActivityStartToken: "not-hex" }),
    ).toBeNull()
    expect(
      parseMobileSystemNotificationRegistration({ ...raw, promotedNotificationsEnabled: "yes" }),
    ).toBeNull()

    nativeMocks.invoke.mockResolvedValueOnce(raw)
    await snapshotMobileSystemNotificationRegistration()
    expect(mobileSystemNotificationCapabilitiesStore.get()).toEqual({
      capabilities: ["rich_ios", "live_activity_ios"],
      liveStatusCapable: true,
      promotedNotificationsEnabled: true,
    })

    // iOS Home Screen Widget sync still runs when Live Activities are disabled (rich_ios only).
    nativeMocks.invoke.mockResolvedValueOnce({ ...raw, capabilities: ["rich_ios"] })
    await snapshotMobileSystemNotificationRegistration()
    expect(mobileSystemNotificationCapabilitiesStore.get()).toEqual({
      capabilities: ["rich_ios"],
      liveStatusCapable: true,
      promotedNotificationsEnabled: true,
    })

    // Legacy mobile binary without capabilities keeps liveStatusCapable false.
    nativeMocks.invoke.mockResolvedValueOnce({ ...raw, capabilities: [] })
    await snapshotMobileSystemNotificationRegistration()
    expect(mobileSystemNotificationCapabilitiesStore.get()).toEqual({
      capabilities: [],
      liveStatusCapable: false,
      promotedNotificationsEnabled: true,
    })
  })

  it("forwards capabilities on registration, hands off Direct Reply token fail-soft, and clears safely", async () => {
    const directReplyToken = `adr_${"c".repeat(64)}`
    const fetchImpl = vi.fn<typeof fetch>(async () =>
      Response.json({ device: { installationId }, directReplyToken }, { status: 200 }),
    )
    nativeMocks.invoke.mockResolvedValueOnce(undefined)

    await postMobileSystemNotificationRegistration(
      snapshot({
        platform: "android",
        providerEnvironment: "production",
        capabilities: ["direct_reply_android", "live_updates_android"],
      }),
      fetchImpl,
      { accountId: "user-1" },
    )
    const sentBody = JSON.parse(String(fetchImpl.mock.calls[0]?.[1]?.body)) as Record<string, unknown>
    expect(sentBody.capabilities).toEqual(["direct_reply_android", "live_updates_android"])
    expect(nativeMocks.invoke).toHaveBeenCalledWith("mobile_direct_reply_set_token", {
      token: directReplyToken,
    })

    // Legacy native shell without mobile_direct_reply_set_token still succeeds.
    nativeMocks.invoke.mockRejectedValueOnce(new Error("Command mobile_direct_reply_set_token not found"))
    await expect(
      postMobileSystemNotificationRegistration(
        snapshot({
          platform: "android",
          providerEnvironment: "production",
          capabilities: ["direct_reply_android"],
        }),
        fetchImpl,
      ),
    ).resolves.toBeUndefined()

    nativeMocks.invoke.mockResolvedValueOnce(undefined)
    await expect(clearMobileDirectReplyToken()).resolves.toBeUndefined()
    expect(nativeMocks.invoke).toHaveBeenLastCalledWith("mobile_direct_reply_clear_token")

    nativeMocks.mobile = false
    nativeMocks.invoke.mockClear()
    await clearMobileDirectReplyToken()
    expect(nativeMocks.invoke).not.toHaveBeenCalled()
  })

  it("syncs and dedupes iOS Live Activity start/update tokens and fails soft in registration controller", async () => {
    resetMobileLiveActivityTokenSyncCache()
    const laStart = "d".repeat(64)
    const laPush = "e".repeat(64)
    const fetchImpl = vi.fn<typeof fetch>(async () => Response.json({ ok: true }, { status: 200 }))

    await postMobileLiveActivityToken(
      { installationId, kind: "start", token: laStart },
      fetchImpl,
      { accountId: "user-1" },
    )
    // Exact duplicate is deduped (0 extra HTTP calls).
    await postMobileLiveActivityToken(
      { installationId, kind: "start", token: laStart },
      fetchImpl,
      { accountId: "user-1" },
    )
    expect(fetchImpl).toHaveBeenCalledTimes(1)
    expect(String(fetchImpl.mock.calls[0]?.[0])).toContain(
      "/api/community/notifications/live-activity-token",
    )

    // Clearing to null sends a new request; resetting cache allows re-sync after logout.
    await postMobileLiveActivityToken(
      { installationId, kind: "start", token: null },
      fetchImpl,
      { accountId: "user-1" },
    )
    expect(fetchImpl).toHaveBeenCalledTimes(2)
    resetMobileLiveActivityTokenSyncCache()
    await postMobileLiveActivityToken(
      { installationId, kind: "start", token: null },
      fetchImpl,
      { accountId: "user-1" },
    )
    expect(fetchImpl).toHaveBeenCalledTimes(3)

    // Validation & failure do not poison dedupe cache.
    await expect(
      postMobileLiveActivityToken({ installationId: "bad-id", kind: "start", token: null }, fetchImpl),
    ).rejects.toThrow("invalid_installation_id")
    await expect(
      postMobileLiveActivityToken({ installationId, kind: "update", token: "bad" }, fetchImpl),
    ).rejects.toThrow("invalid_live_activity_token")

    const failFetch = vi.fn<typeof fetch>(async () => Response.json({ error: "fail" }, { status: 500 }))
    await expect(
      postMobileLiveActivityToken({ installationId, kind: "update", token: laPush }, failFetch),
    ).rejects.toThrow("live_activity_token_sync_failed")

    // Registration controller calls syncLiveActivityToken for start/update and survives LA sync failure.
    const syncLiveActivityToken = vi
      .fn()
      .mockRejectedValueOnce(new Error("transient"))
      .mockResolvedValueOnce(undefined)
    const deps = registrationDeps({
      snapshot: vi.fn(async () =>
        snapshot({
          platform: "ios",
          capabilities: ["live_activity_ios"],
          liveActivityStartToken: laStart,
          liveActivityPushToken: laPush,
        }),
      ),
      syncLiveActivityToken,
    })
    const controller = createMobileSystemNotificationRegistrationController(deps)
    await controller.sync()
    expect(syncLiveActivityToken).toHaveBeenCalledTimes(2)
    expect(syncLiveActivityToken).toHaveBeenNthCalledWith(1, {
      installationId,
      kind: "start",
      token: laStart,
    })
    expect(syncLiveActivityToken).toHaveBeenNthCalledWith(2, {
      installationId,
      kind: "update",
      token: laPush,
    })
  })
})

describe("mobile notification activation legacy N-1 fallback and peek error classification", () => {
  it("falls back from peek_activation to take_activation on Tauri command_not_found, caches legacy mode only on success, and makes ack a clean no-op", async () => {
    const payload = { notificationId, messageId: "message_1", targetId: "channel_1" }
    nativeMocks.invoke
      .mockRejectedValueOnce(new Error("Command mobile_system_notification_peek_activation not found"))
      .mockResolvedValueOnce(payload)
      .mockResolvedValueOnce(null)

    await expect(peekMobileSystemNotificationActivation()).resolves.toEqual(payload)
    expect(nativeMocks.invoke).toHaveBeenNthCalledWith(1, "mobile_system_notification_peek_activation")
    expect(nativeMocks.invoke).toHaveBeenNthCalledWith(2, "mobile_system_notification_take_activation")

    // Once legacy take_activation succeeded, subsequent peeks go straight to take_activation.
    await expect(peekMobileSystemNotificationActivation()).resolves.toBeNull()
    expect(nativeMocks.invoke).toHaveBeenCalledTimes(3)
    expect(nativeMocks.invoke).toHaveBeenNthCalledWith(3, "mobile_system_notification_take_activation")

    // In legacy mode, ack is a clean no-op (no IPC invoke) while still enforcing UUID validation.
    await expect(ackMobileSystemNotificationActivation(notificationId)).resolves.toBeUndefined()
    expect(nativeMocks.invoke).toHaveBeenCalledTimes(3)
    await expect(ackMobileSystemNotificationActivation("not-a-uuid")).rejects.toThrow(
      "invalid_notification_id",
    )
  })

  it("matches Tauri v2 release ACL rejection and debug command-missing errors, caching legacy mode on success", async () => {
    const payload = { notificationId, messageId: "message_acl", targetId: "channel_1" }
    nativeMocks.invoke
      .mockRejectedValueOnce("Command mobile_system_notification_peek_activation not allowed by ACL")
      .mockResolvedValueOnce(payload)
      .mockResolvedValueOnce(null)

    await expect(peekMobileSystemNotificationActivation()).resolves.toEqual(payload)
    await expect(peekMobileSystemNotificationActivation()).resolves.toBeNull()
    expect(nativeMocks.invoke.mock.calls.map((c) => c[0])).toEqual([
      "mobile_system_notification_peek_activation",
      "mobile_system_notification_take_activation",
      "mobile_system_notification_take_activation",
    ])

    // Debug-build ACL command-missing format and Tauri v2 release window ACL strings also fall back.
    for (const aclError of [
      "mobile_system_notification_peek_activation not allowed. Command not found",
      "Command not allowed on any window",
      "mobile_system_notification_peek_activation not allowed on window",
    ]) {
      resetMobileSystemNotificationLegacyModeForTests()
      nativeMocks.invoke.mockReset()
      nativeMocks.invoke
        .mockRejectedValueOnce(aclError)
        .mockResolvedValueOnce(null)
        .mockResolvedValueOnce(null)

      await expect(peekMobileSystemNotificationActivation()).resolves.toBeNull()
      await expect(peekMobileSystemNotificationActivation()).resolves.toBeNull()
      expect(nativeMocks.invoke.mock.calls.map((c) => c[0])).toEqual([
        "mobile_system_notification_peek_activation",
        "mobile_system_notification_take_activation",
        "mobile_system_notification_take_activation",
      ])
    }
  })

  it("classifies ACL rejection as command_not_found when take_activation fallback also rejects", async () => {
    const aclFallbackError = new Error("Command mobile_system_notification_take_activation not allowed by ACL")
    nativeMocks.invoke
      .mockRejectedValueOnce("Command mobile_system_notification_peek_activation not allowed by ACL")
      .mockRejectedValueOnce(aclFallbackError)

    const rejected = await peekMobileSystemNotificationActivation().catch((err) => err)
    expect(rejected).toBe(aclFallbackError)
    expect(classifyMobilePushPeekError(rejected)).toBe("command_not_found")
  })

  it("does not cache legacy mode if take_activation rejects or returns an invalid payload", async () => {
    nativeMocks.invoke
      .mockRejectedValueOnce(new Error("Command mobile_system_notification_peek_activation not found"))
      .mockRejectedValueOnce(new Error("store_unavailable"))
      .mockRejectedValueOnce(new Error("Command mobile_system_notification_peek_activation not found"))
      .mockResolvedValueOnce({ notificationId: "bad-uuid", messageId: "m1", targetId: "c1" })
      .mockResolvedValueOnce(null)

    await expect(peekMobileSystemNotificationActivation()).rejects.toThrow("store_unavailable")
    await expect(peekMobileSystemNotificationActivation()).rejects.toThrow("invalid_native_response")
    // Legacy mode must NOT have been cached, so the next call still tries peek_activation first.
    await expect(peekMobileSystemNotificationActivation()).resolves.toBeNull()
    expect(nativeMocks.invoke.mock.calls.map((c) => c[0])).toEqual([
      "mobile_system_notification_peek_activation",
      "mobile_system_notification_take_activation",
      "mobile_system_notification_peek_activation",
      "mobile_system_notification_take_activation",
      "mobile_system_notification_peek_activation",
    ])
  })

  it("never falls back to take_activation on store_unavailable, untrusted_caller, invalid args, or unrelated command errors", async () => {
    for (const err of [
      new Error("store_unavailable"),
      new Error("untrusted_caller"),
      new Error("Command other_command not found"),
      new Error("other_command not allowed on window"),
      new Error("invalid args"),
      new Error("Command mobile_system_notification_peek_activation: invalid args"),
      new Error("ipc timeout"),
    ]) {
      nativeMocks.invoke.mockReset()
      nativeMocks.invoke.mockRejectedValueOnce(err)
      await expect(peekMobileSystemNotificationActivation()).rejects.toThrow()
      expect(nativeMocks.invoke).toHaveBeenCalledTimes(1)
      expect(nativeMocks.invoke).toHaveBeenCalledWith("mobile_system_notification_peek_activation")
    }
  })

  it("swallows command_not_found and release ACL errors on ack_activation while rethrowing real errors", async () => {
    nativeMocks.invoke
      .mockRejectedValueOnce(new Error("Command mobile_system_notification_ack_activation not found"))
      .mockRejectedValueOnce("Command mobile_system_notification_ack_activation not allowed by ACL")
      .mockRejectedValueOnce("Command not allowed on any window")
      .mockRejectedValueOnce("mobile_system_notification_ack_activation not allowed on window")
      .mockRejectedValueOnce(new Error("Command mobile_system_notification_ack_activation: invalid args"))
      .mockRejectedValueOnce(new Error("store_unavailable"))

    await expect(ackMobileSystemNotificationActivation(notificationId)).resolves.toBeUndefined()
    await expect(ackMobileSystemNotificationActivation(notificationId)).resolves.toBeUndefined()
    await expect(ackMobileSystemNotificationActivation(notificationId)).resolves.toBeUndefined()
    await expect(ackMobileSystemNotificationActivation(notificationId)).resolves.toBeUndefined()
    await expect(ackMobileSystemNotificationActivation(notificationId)).rejects.toThrow("invalid args")
    await expect(ackMobileSystemNotificationActivation(notificationId)).rejects.toThrow("store_unavailable")
  })

  it("classifies peek errors (including plain-object Rust errors and release ACL rejections) into zero-PII slugs", () => {
    const cases: Array<[unknown, string]> = [
      [new Error("Command mobile_system_notification_peek_activation not found"), "command_not_found"],
      ["Command mobile_system_notification_peek_activation not allowed by ACL", "command_not_found"],
      ["Command not allowed on any window", "command_not_found"],
      ["mobile_system_notification_peek_activation not allowed on window", "command_not_found"],
      ["mobile_system_notification_peek_activation not allowed. Command not found", "command_not_found"],
      [new Error("invalid args"), "unknown"],
      [new Error("Command mobile_system_notification_peek_activation: invalid args"), "unknown"],
      [{ code: "store_unavailable", message: "Native push storage is unavailable" }, "store_unavailable"],
      [{ code: "untrusted_caller", message: "Caller is not trusted" }, "untrusted_caller"],
      [{ code: "invalid_native_response", message: "malformed payload" }, "invalid_native_response"],
      [new Error("untrusted_caller: https://evil.example"), "untrusted_caller"],
      [new Error("store_unavailable while reading /data/user/0/secret"), "store_unavailable"],
      [new Error("invalid_native_response"), "invalid_native_response"],
      [new Error("unexpected sqlite busy for u_alice_secret"), "unknown"],
      [{ code: 500, message: 123 }, "unknown"],
      [null, "unknown"],
    ]
    for (const [input, expected] of cases) {
      const slug = classifyMobilePushPeekError(input)
      expect(slug).toBe(expected)
      expect(slug).toMatch(/^[\w.-]{1,48}$/)
    }
  })
})
