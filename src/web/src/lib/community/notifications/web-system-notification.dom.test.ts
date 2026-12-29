import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import { clearAccountLocalStorage } from "@/lib/community/account-local-storage"
import {
  WEB_NOTIFICATION_ACTIVATE,
  WEB_NOTIFICATION_CLEAR_VIEWER,
  WEB_NOTIFICATION_DISMISS_CONVERSATION,
  WEB_NOTIFICATION_SHOW,
} from "@/lib/service-worker/web-notifications"
import {
  clearWebSystemNotificationsForViewer,
  disableWebNotifications,
  dismissWebSystemNotificationConversation,
  enableWebNotifications,
  getServerWebNotificationSettingsSnapshot,
  getWebNotificationPermission,
  getWebNotificationSettingsSnapshot,
  getWebNotificationSupportStatus,
  isWebNotificationsEnabled,
  listenWebSystemNotificationActivations,
  showWebSystemNotification,
  subscribeWebNotificationSettings,
} from "./web-system-notification"

const tauriFlag = vi.hoisted(() => ({ value: false }))
vi.mock("@alook/shared/mode", async () => {
  const actual = await vi.importActual<typeof import("@alook/shared/mode")>("@alook/shared/mode")
  return { ...actual, isTauri: () => tauriFlag.value }
})

function stubBrowserNotificationEnv(options: {
  permission?: NotificationPermission
  requestPermission?: () => Promise<NotificationPermission>
  secure?: boolean
  serviceWorker?: Partial<ServiceWorkerContainer> | null
  userAgent?: string
  platform?: string
  maxTouchPoints?: number
  standalone?: boolean
} = {}) {
  const requestPermission = vi.fn(options.requestPermission ?? (async () => "granted" as const))
  Object.defineProperty(window, "isSecureContext", {
    configurable: true,
    value: options.secure ?? true,
  })
  if (options.permission !== undefined) {
    vi.stubGlobal("Notification", {
      permission: options.permission,
      requestPermission,
    })
  }
  if (options.serviceWorker !== undefined) {
    Object.defineProperty(navigator, "serviceWorker", {
      configurable: true,
      value: options.serviceWorker,
    })
  }
  if (options.userAgent !== undefined) {
    Object.defineProperty(navigator, "userAgent", {
      configurable: true,
      value: options.userAgent,
    })
  }
  if (options.platform !== undefined) {
    Object.defineProperty(navigator, "platform", {
      configurable: true,
      value: options.platform,
    })
  }
  if (options.maxTouchPoints !== undefined) {
    Object.defineProperty(navigator, "maxTouchPoints", {
      configurable: true,
      value: options.maxTouchPoints,
    })
  }
  Object.defineProperty(navigator, "standalone", {
    configurable: true,
    value: options.standalone ?? false,
  })
  return { requestPermission }
}

beforeEach(() => {
  tauriFlag.value = false
  window.localStorage.clear()
  stubBrowserNotificationEnv({
    permission: "default",
    secure: true,
    userAgent: "Mozilla/5.0 (Macintosh; Intel Mac OS X 14_0) Chrome/130.0.0.0",
    platform: "MacIntel",
    maxTouchPoints: 0,
    standalone: false,
    serviceWorker: {
      getRegistration: vi.fn(async () => undefined),
      addEventListener: vi.fn(),
      removeEventListener: vi.fn(),
      controller: null,
    },
  })
})

afterEach(() => {
  window.localStorage.clear()
  delete (window as Window & { alookNativeNotificationPresentationV1?: unknown })
    .alookNativeNotificationPresentationV1
  vi.restoreAllMocks()
  vi.unstubAllGlobals()
})

describe("web system notification capability and opt-in state", () => {
  it("distinguishes native Tauri, iOS Safari non-PWA, iOS standalone PWA, and unsupported contexts", () => {
    expect(getServerWebNotificationSettingsSnapshot()).toEqual({
      support: "unsupported",
      permission: "unsupported",
      enabled: false,
    })
    expect(getWebNotificationSupportStatus()).toBe("supported")

    tauriFlag.value = true
    expect(getWebNotificationSupportStatus()).toBe("native")
    tauriFlag.value = false

    stubBrowserNotificationEnv({
      permission: "default",
      userAgent: "Mozilla/5.0 (iPhone; CPU iPhone OS 18_0 like Mac OS X)",
      standalone: false,
    })
    expect(getWebNotificationSupportStatus()).toBe("ios_install_required")

    stubBrowserNotificationEnv({
      permission: "default",
      userAgent: "Mozilla/5.0 (iPhone; CPU iPhone OS 18_0 like Mac OS X)",
      standalone: true,
    })
    expect(getWebNotificationSupportStatus()).toBe("supported")

    stubBrowserNotificationEnv({
      permission: "default",
      userAgent: "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7)",
      platform: "MacIntel",
      maxTouchPoints: 5,
      standalone: false,
    })
    expect(getWebNotificationSupportStatus()).toBe("ios_install_required")

    stubBrowserNotificationEnv({
      permission: "default",
      secure: false,
      userAgent: "Mozilla/5.0 Chrome/130.0",
      maxTouchPoints: 0,
    })
    expect(getWebNotificationSupportStatus()).toBe("unsupported")
  })

  it("enables on user gesture, syncs across tabs and account reset, and clears on disable", async () => {
    const postMessage = vi.fn()
    const { requestPermission } = stubBrowserNotificationEnv({
      permission: "default",
      requestPermission: async () => {
        (window.Notification as unknown as { permission: NotificationPermission }).permission = "granted"
        return "granted"
      },
      serviceWorker: {
        getRegistration: vi.fn(async () => ({ active: { postMessage } } as unknown as ServiceWorkerRegistration)),
        addEventListener: vi.fn(),
        removeEventListener: vi.fn(),
        controller: null,
      },
    })

    const initial = getWebNotificationSettingsSnapshot("viewer_1")
    expect(initial).toEqual({ support: "supported", permission: "default", enabled: false })
    expect(getWebNotificationSettingsSnapshot("viewer_1")).toBe(initial)

    const listener = vi.fn()
    const unsubscribe = subscribeWebNotificationSettings("viewer_1", listener)
    expect(await enableWebNotifications("viewer_1")).toBe("granted")
    expect(requestPermission).toHaveBeenCalledOnce()
    expect(isWebNotificationsEnabled("viewer_1")).toBe(true)
    expect(getWebNotificationPermission()).toBe("granted")
    expect(listener).toHaveBeenCalled()

    // Cross-tab storage event and visible focus notify subscriber.
    listener.mockClear()
    window.dispatchEvent(
      new StorageEvent("storage", { key: "alook:web-notifications:enabled:v1:viewer_1" }),
    )
    vi.spyOn(document, "visibilityState", "get").mockReturnValue("visible")
    document.dispatchEvent(new Event("visibilitychange"))
    expect(listener).toHaveBeenCalledTimes(2)

    // Clear account storage scrubs the account-scoped preference key and notifies listeners.
    listener.mockClear()
    clearAccountLocalStorage("viewer_1")
    expect(isWebNotificationsEnabled("viewer_1")).toBe(false)
    expect(listener).toHaveBeenCalled()

    // Re-enable then disable clears active SW notifications.
    expect(await enableWebNotifications("viewer_1")).toBe("granted")
    await disableWebNotifications("viewer_1")
    expect(isWebNotificationsEnabled("viewer_1")).toBe(false)
    expect(postMessage).toHaveBeenCalledWith({
      type: WEB_NOTIFICATION_CLEAR_VIEWER,
      viewerUserId: "viewer_1",
    })

    unsubscribe()
  })

  it("handles denied permission and unsupported enable calls cleanly", async () => {
    stubBrowserNotificationEnv({
      permission: "default",
      requestPermission: async () => {
        (window.Notification as unknown as { permission: NotificationPermission }).permission = "denied"
        return "denied"
      },
    })
    expect(await enableWebNotifications("viewer_1")).toBe("denied")
    expect(isWebNotificationsEnabled("viewer_1")).toBe(false)

    tauriFlag.value = true
    expect(await enableWebNotifications("viewer_1")).toBe("unsupported")
    tauriFlag.value = false

    // Storage / getRegistration errors fail closed without throwing.
    vi.spyOn(Storage.prototype, "getItem").mockImplementationOnce(() => {
      throw new Error("storage blocked")
    })
    expect(isWebNotificationsEnabled("viewer_1")).toBe(false)
    stubBrowserNotificationEnv({
      permission: "granted",
      serviceWorker: {
        getRegistration: vi.fn(async () => {
          throw new Error("sw unavailable")
        }),
        addEventListener: vi.fn(),
        removeEventListener: vi.fn(),
        controller: null,
      },
    })
    await expect(clearWebSystemNotificationsForViewer("viewer_1")).resolves.toBeUndefined()
  })
})

describe("web system notification service worker bridge", () => {
  it("posts show payload to active worker and suppresses when focused tab views target", async () => {
    const postMessage = vi.fn()
    stubBrowserNotificationEnv({
      permission: "granted",
      serviceWorker: {
        getRegistration: vi.fn(async () => ({ active: { postMessage } } as unknown as ServiceWorkerRegistration)),
        addEventListener: vi.fn(),
        removeEventListener: vi.fn(),
        controller: null,
      },
    })
    window.localStorage.setItem("alook:web-notifications:enabled:v1:viewer_1", "1")
    const candidate = {
      viewerUserId: "viewer_1",
      title: "Server · #general",
      body: "Alice: Hello",
      target: {
        kind: "server" as const,
        serverId: "server_1",
        channelId: "channel_1",
        messageId: "msg_1",
        seq: 4,
      },
    }

    vi.spyOn(document, "visibilityState", "get").mockReturnValue("visible")
    vi.spyOn(document, "hasFocus").mockReturnValue(true)
    ;(window as Window & { alookNativeNotificationPresentationV1?: (identity: unknown) => boolean })
      .alookNativeNotificationPresentationV1 = () => true

    await showWebSystemNotification(candidate)
    expect(postMessage).not.toHaveBeenCalled()

    ;(window as Window & { alookNativeNotificationPresentationV1?: (identity: unknown) => boolean })
      .alookNativeNotificationPresentationV1 = () => false
    await showWebSystemNotification(candidate)
    expect(postMessage).toHaveBeenCalledWith({
      type: WEB_NOTIFICATION_SHOW,
      payload: {
        title: "Server · #general",
        body: "Alice: Hello",
        data: {
          version: 1,
          notificationId: "v1:viewer_1:msg_1",
          viewerUserId: "viewer_1",
          targetId: "channel_1",
          serverId: "server_1",
          messageId: "msg_1",
          seq: 4,
          href: "/c/channels/server_1/channel_1?seq=4",
          pathname: "/c/channels/server_1/channel_1",
        },
      },
    })
  })

  it("dismisses via active worker or direct registration.getNotifications fallback", async () => {
    const postMessage = vi.fn()
    stubBrowserNotificationEnv({
      permission: "granted",
      serviceWorker: {
        getRegistration: vi.fn(async () => ({ active: { postMessage } } as unknown as ServiceWorkerRegistration)),
        addEventListener: vi.fn(),
        removeEventListener: vi.fn(),
        controller: null,
      },
    })
    await dismissWebSystemNotificationConversation("viewer_1", "channel_1")
    expect(postMessage).toHaveBeenCalledWith({
      type: WEB_NOTIFICATION_DISMISS_CONVERSATION,
      viewerUserId: "viewer_1",
      targetId: "channel_1",
    })

    // Fallback when registration has getNotifications without active worker.
    const closeConv = vi.fn()
    const closeViewer = vi.fn()
    stubBrowserNotificationEnv({
      permission: "granted",
      serviceWorker: {
        getRegistration: vi.fn(async () => ({
          active: null,
          getNotifications: vi.fn(async (filter?: { tag?: string }) =>
            filter?.tag
              ? [{ tag: filter.tag, close: closeConv }]
              : [{ tag: "alook:conv:viewer_1:channel_1", close: closeViewer }],
          ),
        } as unknown as ServiceWorkerRegistration)),
        addEventListener: vi.fn(),
        removeEventListener: vi.fn(),
        controller: null,
      },
    })
    await dismissWebSystemNotificationConversation("viewer_1", "channel_1")
    await clearWebSystemNotificationsForViewer("viewer_1")
    expect(closeConv).toHaveBeenCalledOnce()
    expect(closeViewer).toHaveBeenCalledOnce()
  })

  it("listens for valid SW activation messages and rejects invalid payloads", () => {
    let messageHandler: ((event: MessageEvent<unknown>) => void) | undefined
    stubBrowserNotificationEnv({
      permission: "granted",
      serviceWorker: {
        getRegistration: vi.fn(async () => undefined),
        addEventListener: vi.fn((type: string, handler: EventListenerOrEventListenerObject) => {
          if (type === "message" && typeof handler === "function") {
            messageHandler = handler as (event: MessageEvent<unknown>) => void
          }
        }),
        removeEventListener: vi.fn(),
        controller: null,
      },
    })

    const onActivate = vi.fn((_data, reply) => reply({ accepted: true }))
    const stop = listenWebSystemNotificationActivations(onActivate)

    const badPort = { postMessage: vi.fn() }
    messageHandler?.({
      data: { type: WEB_NOTIFICATION_ACTIVATE, data: { bad: true } },
      ports: [badPort],
    } as unknown as MessageEvent<unknown>)
    expect(badPort.postMessage).toHaveBeenCalledWith({ accepted: false, reason: "unavailable" })
    expect(onActivate).not.toHaveBeenCalled()

    const validPort = { postMessage: vi.fn() }
    const validData = {
      version: 1,
      notificationId: "v1:viewer_1:msg_1",
      viewerUserId: "viewer_1",
      targetId: "dm_1",
      messageId: "msg_1",
      href: "/c/me/dm_1",
      pathname: "/c/me/dm_1",
    }
    messageHandler?.({
      data: { type: WEB_NOTIFICATION_ACTIVATE, data: validData },
      ports: [validPort],
    } as unknown as MessageEvent<unknown>)
    expect(onActivate).toHaveBeenCalledOnce()
    expect(validPort.postMessage).toHaveBeenCalledWith({ accepted: true })

    stop()
  })

  it("handles showWebSystemNotification cleanly when no active service worker is available", async () => {
    stubBrowserNotificationEnv({
      permission: "granted",
      serviceWorker: {
        getRegistration: vi.fn(async () => undefined),
        addEventListener: vi.fn(),
        removeEventListener: vi.fn(),
        controller: null,
      },
    })
    window.localStorage.setItem("alook:web-notifications:enabled:v1:viewer_1", "1")
    await expect(
      showWebSystemNotification({
        viewerUserId: "viewer_1",
        title: "Alook",
        body: "Hello",
        target: {
          kind: "dm",
          channelId: "dm_1",
          messageId: "msg_missing_sw",
          seq: 1,
        },
      }),
    ).resolves.toBeUndefined()
  })
})
