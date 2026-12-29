import React from "react"
import { QueryClient, QueryClientProvider } from "@tanstack/react-query"
import { render, screen, setupUser, waitFor } from "@/test/react-dom-harness"
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import { webSdk } from "@/lib/alook-sdk"
import { toastApiError } from "@/lib/api/client"
import { communityKeys } from "@/lib/query-keys"
import { tid } from "@/lib/community/testids"
import { WebNotificationSettings } from "./web-notification-settings"
import { UserSettings } from "./user-settings"

const tauriFlag = vi.hoisted(() => ({ value: false }))
vi.mock("@alook/shared/mode", async () => {
  const actual = await vi.importActual<typeof import("@alook/shared/mode")>("@alook/shared/mode")
  return { ...actual, isTauri: () => tauriFlag.value }
})

vi.mock("@/lib/api/client", async () => {
  const actual = await vi.importActual<typeof import("@/lib/api/client")>("@/lib/api/client")
  return { ...actual, toastApiError: vi.fn() }
})

vi.mock("@/lib/query-persister", () => ({
  clearAllPersistedCaches: vi.fn(async () => undefined),
  getPersistedCacheSizeBytes: vi.fn(async () => 0),
  formatBytes: () => "0 B",
}))

function createTestQueryClient() {
  return new QueryClient({
    defaultOptions: { queries: { retry: false }, mutations: { retry: false } },
  })
}

function renderWithQuery(element: React.ReactNode, client = createTestQueryClient()) {
  return {
    client,
    ...render(element, {
      wrapper: ({ children }: { children: React.ReactNode }) => (
        <QueryClientProvider client={client}>{children}</QueryClientProvider>
      ),
    }),
  }
}

function makeUserSettingsProps(overrides: Partial<React.ComponentProps<typeof UserSettings>> = {}) {
  return {
    userId: "viewer_1",
    userName: "Alice",
    userEmail: "alice@example.com",
    aboutMe: "",
    avatar: "",
    statusEmoji: null,
    statusText: null,
    billingEnabled: false,
    computerUseEnabled: false,
    onClose: vi.fn(),
    onSave: vi.fn(),
    onAccountDeleted: vi.fn(async () => undefined),
    ...overrides,
  }
}

let getPrefsSpy: ReturnType<typeof vi.spyOn>
let updatePrefsSpy: ReturnType<typeof vi.spyOn>

beforeEach(() => {
  tauriFlag.value = false
  window.localStorage.clear()
  vi.mocked(toastApiError).mockClear()
  getPrefsSpy = vi
    .spyOn(webSdk.me, "getNotificationPreferences")
    .mockResolvedValue({ notifyBotMemoryUpdates: true })
  updatePrefsSpy = vi
    .spyOn(webSdk.me, "updateNotificationPreferences")
    .mockImplementation(async (body) => ({
      notifyBotMemoryUpdates: body.notifyBotMemoryUpdates,
    }))
  Object.defineProperty(window, "isSecureContext", { configurable: true, value: true })
  Object.defineProperty(navigator, "userAgent", {
    configurable: true,
    value: "Mozilla/5.0 (Macintosh; Intel Mac OS X 14_0) Chrome/130.0.0.0",
  })
  Object.defineProperty(navigator, "maxTouchPoints", { configurable: true, value: 0 })
  Object.defineProperty(navigator, "standalone", { configurable: true, value: false })
  Object.defineProperty(navigator, "serviceWorker", {
    configurable: true,
    value: {
      getRegistration: vi.fn(async () => undefined),
      addEventListener: vi.fn(),
      removeEventListener: vi.fn(),
      controller: null,
    },
  })
})

afterEach(() => {
  window.localStorage.clear()
  vi.restoreAllMocks()
  vi.unstubAllGlobals()
})

describe("WebNotificationSettings", () => {
  it("toggles opt-in permission on user gesture and clears when turned off", async () => {
    const postMessage = vi.fn()
    Object.defineProperty(navigator, "serviceWorker", {
      configurable: true,
      value: {
        getRegistration: vi.fn(async () => ({ active: { postMessage } })),
        addEventListener: vi.fn(),
        removeEventListener: vi.fn(),
        controller: null,
      },
    })
    const requestPermission = vi.fn(async () => {
      (window.Notification as unknown as { permission: NotificationPermission }).permission = "granted"
      return "granted" as const
    })
    vi.stubGlobal("Notification", { permission: "default", requestPermission })

    const user = setupUser()
    renderWithQuery(<WebNotificationSettings userId="viewer_1" />)

    const toggle = screen.getByTestId(tid.settingsWebNotificationsSwitch)
    expect(toggle).toHaveAttribute("aria-checked", "false")
    expect(screen.getByTestId(tid.settingsWebNotificationsStatus)).toHaveTextContent(
      "Alerts while Alook is open.",
    )

    await user.click(toggle)
    await waitFor(() => expect(toggle).toHaveAttribute("aria-checked", "true"))
    expect(requestPermission).toHaveBeenCalledOnce()
    expect(screen.getByTestId(tid.settingsWebNotificationsStatus)).toHaveTextContent(
      "Alerts while Alook is open.",
    )

    await user.click(toggle)
    await waitFor(() => expect(toggle).toHaveAttribute("aria-checked", "false"))
    expect(postMessage).toHaveBeenCalledWith({
      type: "alook:web-notification:clear-viewer",
      viewerUserId: "viewer_1",
    })
  })

  it.each([
    [
      "denied",
      { support: "supported" as const, permission: "denied" as const, enabled: false },
      "Blocked in browser settings.",
    ],
    [
      "ios_install_required",
      { support: "ios_install_required" as const, permission: "unsupported" as const, enabled: false },
      "Add to Home Screen to enable.",
    ],
    [
      "unsupported",
      { support: "unsupported" as const, permission: "unsupported" as const, enabled: false },
      "Not supported in this browser.",
    ],
  ])("disables toggle and renders concise hint for %s state", (_label, snapshot, expectedText) => {
    renderWithQuery(<WebNotificationSettings userId="viewer_1" initialSnapshot={snapshot} />)
    const toggle = screen.getByTestId(tid.settingsWebNotificationsSwitch)
    expect(toggle).toHaveAttribute("aria-disabled", "true")
    expect(toggle).toHaveAttribute("data-disabled", "")
    expect(screen.getByTestId(tid.settingsWebNotificationsStatus)).toHaveTextContent(expectedText)
  })

  it("defaults bot memory updates to ON, optimistically updates, guards double-clicks, and syncs cache", async () => {
    let resolvePatch!: (value: { notifyBotMemoryUpdates: boolean }) => void
    updatePrefsSpy.mockImplementationOnce(
      () => new Promise((resolve) => {
        resolvePatch = resolve
      }),
    )

    const user = setupUser()
    const { client } = renderWithQuery(<WebNotificationSettings userId="viewer_1" />)

    const botMemorySwitch = screen.getByTestId(tid.settingsBotMemoryNotificationsSwitch)
    expect(botMemorySwitch).toHaveAttribute("aria-checked", "true")
    await waitFor(() => expect(getPrefsSpy).toHaveBeenCalledOnce())

    await user.click(botMemorySwitch)
    await waitFor(() => expect(botMemorySwitch).toHaveAttribute("aria-checked", "false"))
    expect(client.getQueryData(communityKeys.notificationPreferences())).toEqual({
      notifyBotMemoryUpdates: false,
    })

    // Rapid second click while in-flight is ignored until the mutation settles.
    await user.click(botMemorySwitch)
    expect(updatePrefsSpy).toHaveBeenCalledTimes(1)
    expect(updatePrefsSpy).toHaveBeenCalledWith({ notifyBotMemoryUpdates: false })

    resolvePatch({ notifyBotMemoryUpdates: false })
    await waitFor(() => expect(botMemorySwitch).not.toHaveAttribute("aria-disabled", "true"))
    expect(client.getQueryData(communityKeys.notificationPreferences())).toEqual({
      notifyBotMemoryUpdates: false,
    })
  })

  it("reads seeded notification preferences without extra fetch and rolls back with toast on error", async () => {
    const apiError = new Error("Network failure")
    updatePrefsSpy.mockRejectedValueOnce(apiError)

    const client = createTestQueryClient()
    client.setQueryData(communityKeys.notificationPreferences(), {
      notifyBotMemoryUpdates: true,
    })

    const user = setupUser()
    renderWithQuery(<WebNotificationSettings userId="viewer_1" />, client)

    const botMemorySwitch = screen.getByTestId(tid.settingsBotMemoryNotificationsSwitch)
    expect(botMemorySwitch).toHaveAttribute("aria-checked", "true")
    expect(getPrefsSpy).not.toHaveBeenCalled()

    await user.click(botMemorySwitch)
    await waitFor(() => expect(toastApiError).toHaveBeenCalledWith(
      apiError,
      "Couldn't update notification settings",
    ))
    expect(botMemorySwitch).toHaveAttribute("aria-checked", "true")
    expect(client.getQueryData(communityKeys.notificationPreferences())).toEqual({
      notifyBotMemoryUpdates: true,
    })
  })

  it("disables bot memory switch when signed out and supports local preview toggle", async () => {
    const user = setupUser()
    const signedOut = renderWithQuery(<WebNotificationSettings userId={null} />)
    const signedOutSwitch = screen.getByTestId(tid.settingsBotMemoryNotificationsSwitch)
    expect(signedOutSwitch).toHaveAttribute("aria-disabled", "true")
    await user.click(signedOutSwitch)
    expect(updatePrefsSpy).not.toHaveBeenCalled()
    signedOut.unmount()

    renderWithQuery(
      <WebNotificationSettings
        userId="viewer_1"
        webNotificationsEnabled={false}
        initialBotMemoryUpdatesEnabled={false}
      />,
    )
    const previewSwitch = screen.getByTestId(tid.settingsBotMemoryNotificationsSwitch)
    expect(previewSwitch).toHaveAttribute("aria-checked", "false")
    expect(screen.queryByTestId(tid.settingsWebNotificationsSwitch)).not.toBeInTheDocument()
    await user.click(previewSwitch)
    expect(previewSwitch).toHaveAttribute("aria-checked", "true")
    expect(updatePrefsSpy).not.toHaveBeenCalled()
  })
})

describe("UserSettings Advanced Notifications sub-tab", () => {
  it("renders Notifications sub-tab on both Web and Tauri and keeps initialTab='notifications'", async () => {
    vi.stubGlobal("Notification", { permission: "default", requestPermission: vi.fn() })
    const user = setupUser()

    const webView = renderWithQuery(
      <UserSettings {...makeUserSettingsProps({ initialTab: "notifications" })} />,
    )
    expect(screen.getByRole("tab", { name: "Notifications" })).toBeInTheDocument()
    expect(screen.getByTestId(tid.settingsWebNotificationsPanel)).toBeInTheDocument()
    expect(screen.getByTestId(tid.settingsBotMemoryNotificationsSwitch)).toBeInTheDocument()
    expect(screen.getByTestId(tid.settingsWebNotificationsSwitch)).toBeInTheDocument()
    await user.click(screen.getByRole("tab", { name: "Storage" }))
    expect(screen.queryByTestId(tid.settingsWebNotificationsPanel)).not.toBeInTheDocument()
    await user.click(screen.getByRole("tab", { name: "Notifications" }))
    expect(screen.getByTestId(tid.settingsWebNotificationsPanel)).toBeInTheDocument()
    webView.unmount()

    tauriFlag.value = true
    renderWithQuery(
      <UserSettings {...makeUserSettingsProps({ initialTab: "notifications" })} />,
    )
    expect(screen.getByRole("tab", { name: "Notifications" })).toHaveAttribute("aria-selected", "true")
    expect(screen.getByTestId(tid.settingsWebNotificationsPanel)).toBeInTheDocument()
    expect(screen.getByTestId(tid.settingsBotMemoryNotificationsSwitch)).toBeInTheDocument()
    expect(screen.queryByTestId(tid.settingsWebNotificationsSwitch)).not.toBeInTheDocument()
  })
})
