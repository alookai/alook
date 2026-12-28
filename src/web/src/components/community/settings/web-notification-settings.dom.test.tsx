import React from "react"
import { QueryClient, QueryClientProvider } from "@tanstack/react-query"
import { render, screen, setupUser, waitFor } from "@/test/react-dom-harness"
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import { tid } from "@/lib/community/testids"
import { WebNotificationSettings } from "./web-notification-settings"
import { UserSettings } from "./user-settings"

const tauriFlag = vi.hoisted(() => ({ value: false }))
vi.mock("@alook/shared/mode", async () => {
  const actual = await vi.importActual<typeof import("@alook/shared/mode")>("@alook/shared/mode")
  return { ...actual, isTauri: () => tauriFlag.value }
})

vi.mock("@/lib/query-persister", () => ({
  clearAllPersistedCaches: vi.fn(async () => undefined),
  getPersistedCacheSizeBytes: vi.fn(async () => 0),
  formatBytes: () => "0 B",
}))

function renderWithQuery(element: React.ReactNode) {
  const client = new QueryClient()
  return render(element, {
    wrapper: ({ children }: { children: React.ReactNode }) => (
      <QueryClientProvider client={client}>{children}</QueryClientProvider>
    ),
  })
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

beforeEach(() => {
  tauriFlag.value = false
  window.localStorage.clear()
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
    render(<WebNotificationSettings userId="viewer_1" />)

    const toggle = screen.getByTestId(tid.settingsWebNotificationsSwitch)
    expect(toggle).toHaveAttribute("aria-checked", "false")
    expect(screen.getByTestId(tid.settingsWebNotificationsStatus)).toHaveTextContent(
      "Off. Turning this on asks your browser for permission.",
    )

    await user.click(toggle)
    await waitFor(() => expect(toggle).toHaveAttribute("aria-checked", "true"))
    expect(requestPermission).toHaveBeenCalledOnce()
    expect(screen.getByTestId(tid.settingsWebNotificationsStatus)).toHaveTextContent(
      "Enabled for this browser.",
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
      "Add Alook to your Home Screen to enable notifications.",
    ],
    [
      "unsupported",
      { support: "unsupported" as const, permission: "unsupported" as const, enabled: false },
      "Browser notifications are not supported in this browser.",
    ],
  ])("disables toggle and renders concise hint for %s state", (_label, snapshot, expectedText) => {
    render(<WebNotificationSettings userId="viewer_1" initialSnapshot={snapshot} />)
    const toggle = screen.getByTestId(tid.settingsWebNotificationsSwitch)
    expect(toggle).toHaveAttribute("aria-disabled", "true")
    expect(toggle).toHaveAttribute("data-disabled", "")
    expect(screen.getByTestId(tid.settingsWebNotificationsStatus)).toHaveTextContent(expectedText)
  })
})

describe("UserSettings Advanced Notifications sub-tab", () => {
  it("renders Notifications sub-tab on browser Web and hides it inside Tauri", async () => {
    vi.stubGlobal("Notification", { permission: "default", requestPermission: vi.fn() })
    const user = setupUser()

    const webView = renderWithQuery(
      <UserSettings {...makeUserSettingsProps({ initialTab: "notifications" })} />,
    )
    expect(screen.getByRole("tab", { name: "Notifications" })).toBeInTheDocument()
    expect(screen.getByTestId(tid.settingsWebNotificationsPanel)).toBeInTheDocument()
    await user.click(screen.getByRole("tab", { name: "Storage" }))
    expect(screen.queryByTestId(tid.settingsWebNotificationsPanel)).not.toBeInTheDocument()
    await user.click(screen.getByRole("tab", { name: "Notifications" }))
    expect(screen.getByTestId(tid.settingsWebNotificationsPanel)).toBeInTheDocument()
    webView.unmount()

    tauriFlag.value = true
    renderWithQuery(
      <UserSettings {...makeUserSettingsProps({ initialTab: "notifications" })} />,
    )
    expect(screen.queryByRole("tab", { name: "Notifications" })).not.toBeInTheDocument()
    expect(screen.queryByTestId(tid.settingsWebNotificationsPanel)).not.toBeInTheDocument()
  })
})
