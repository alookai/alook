import React from "react"
import { QueryClient, QueryClientProvider } from "@tanstack/react-query"
import { afterEach, describe, expect, it, vi } from "vitest"
import { act, render as renderDom, screen, setupUser, waitFor, within } from "@/test/react-dom-harness"
import type {
  DesktopAutostartController,
  DesktopAutostartStatus,
} from "@/lib/desktop-autostart"
import { tid } from "@/lib/community/testids"
import { DesktopStartupSettings } from "./desktop-startup-settings"
import { UserSettings } from "./user-settings"

const mocks = vi.hoisted(() => ({
  reportClientError: vi.fn(),
  toastApiError: vi.fn(),
}))

vi.mock("@/lib/client-errors", () => ({
  reportClientError: (...args: unknown[]) => mocks.reportClientError(...args),
}))
vi.mock("@/lib/api/client", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/lib/api/client")>()
  return {
    ...actual,
    toastApiError: (...args: unknown[]) => mocks.toastApiError(...args),
  }
})
vi.mock("@/hooks/use-mobile", () => ({ useBreakpoint: () => "desktop", useIsMobile: () => false }))
vi.mock("@/hooks/use-deployment-config", () => ({ useDeploymentConfig: () => ({ billingEnabled: true }) }))
vi.mock("@/hooks/community/use-billing", () => ({ useBilling: () => ({}) }))
vi.mock("@/components/community/billing/billing-sheet", () => ({ BillingContent: () => null }))
vi.mock("@/lib/query-persister", () => ({
  clearAllPersistedCaches: vi.fn(async () => undefined),
  getPersistedCacheSizeBytes: vi.fn(async () => 0),
  formatBytes: (b: number) => `${b} B`,
}))
vi.mock("./automation-settings", () => ({
  AutomationSettings: ({ userId }: { userId: string }) => (
    <div data-testid="mock-automation-settings">Automation for {userId}</div>
  ),
}))

function renderWithQuery(node: React.ReactNode) {
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } })
  return renderDom(node, {
    wrapper: ({ children }: { children: React.ReactNode }) => (
      <QueryClientProvider client={client}>{children}</QueryClientProvider>
    ),
  })
}

function makeStatus(overrides: Partial<DesktopAutostartStatus> = {}): DesktopAutostartStatus {
  return {
    supported: true,
    enabled: false,
    requiresApproval: false,
    disabledBySystem: false,
    canOpenOsSettings: true,
    ...overrides,
  }
}

function makeController(initial: DesktopAutostartStatus) {
  let current = initial
  const getStatus = vi.fn(async () => current)
  const setEnabled = vi.fn(async (enabled: boolean) => {
    current = {
      ...current,
      enabled,
      disabledBySystem: enabled ? false : current.disabledBySystem,
    }
    return current
  })
  const openSystemSettings = vi.fn(async () => undefined)
  const controller: DesktopAutostartController = {
    getStatus,
    setEnabled,
    openSystemSettings,
  }
  return {
    controller,
    setNext: (next: DesktopAutostartStatus) => { current = next },
    getStatus,
    setEnabled,
    openSystemSettings,
  }
}

afterEach(() => {
  mocks.reportClientError.mockReset()
  mocks.toastApiError.mockReset()
})

describe("DesktopStartupSettings", () => {
  it("renders default off copy, toggles on/off via controller, and hides Open Settings normally", async () => {
    const user = setupUser()
    const mock = makeController(makeStatus({ enabled: false, canOpenOsSettings: true }))

    renderWithQuery(<DesktopStartupSettings controller={mock.controller} />)

    const toggle = await screen.findByTestId(tid.settingsDesktopStartupSwitch)
    await waitFor(() => {
      expect(toggle).not.toBeDisabled()
    })
    expect(toggle).toHaveAttribute("aria-checked", "false")
    expect(screen.getByText("Launch at login")).toBeInTheDocument()
    expect(screen.getByTestId(tid.settingsDesktopStartupStatus)).toHaveTextContent(
      "Start Alook silently in the background when you sign in.",
    )
    expect(screen.queryByTestId(tid.settingsDesktopStartupOpenSettings)).toBeNull()

    await user.click(toggle)
    await waitFor(() => {
      expect(mock.setEnabled).toHaveBeenCalledWith(true)
      expect(toggle).toHaveAttribute("aria-checked", "true")
    })

    await user.click(toggle)
    await waitFor(() => {
      expect(mock.setEnabled).toHaveBeenCalledWith(false)
      expect(toggle).toHaveAttribute("aria-checked", "false")
    })
  })

  it("shows Open Settings on macOS requiresApproval when canOpenOsSettings is true", async () => {
    const user = setupUser()
    const status = makeStatus({
      enabled: false,
      requiresApproval: true,
      canOpenOsSettings: true,
    })
    const mock = makeController(status)

    renderWithQuery(
      <DesktopStartupSettings controller={mock.controller} initialStatus={status} />,
    )

    expect(screen.getByTestId(tid.settingsDesktopStartupStatus)).toHaveTextContent(
      "Approve Alook in System Settings to allow launch at login.",
    )
    const openBtn = screen.getByTestId(tid.settingsDesktopStartupOpenSettings)
    expect(openBtn).toHaveTextContent("Open Settings")

    await user.click(openBtn)
    await waitFor(() => {
      expect(mock.openSystemSettings).toHaveBeenCalledTimes(1)
    })
  })

  it("omits Open Settings when disabledBySystem has canOpenOsSettings=false and lets user re-enable", async () => {
    const user = setupUser()
    const status = makeStatus({
      enabled: false,
      disabledBySystem: true,
      canOpenOsSettings: false,
    })
    const mock = makeController(status)

    renderWithQuery(
      <DesktopStartupSettings controller={mock.controller} initialStatus={status} />,
    )

    expect(screen.getByTestId(tid.settingsDesktopStartupStatus)).toHaveTextContent(
      "Disabled in Startup Apps. Toggle on to re-enable.",
    )
    expect(screen.queryByTestId(tid.settingsDesktopStartupOpenSettings)).toBeNull()

    const toggle = screen.getByTestId(tid.settingsDesktopStartupSwitch)
    expect(toggle).not.toBeDisabled()
    await user.click(toggle)

    await waitFor(() => {
      expect(mock.setEnabled).toHaveBeenCalledWith(true)
      expect(toggle).toHaveAttribute("aria-checked", "true")
    })
    expect(screen.getByTestId(tid.settingsDesktopStartupStatus)).toHaveTextContent(
      "Start Alook silently in the background when you sign in.",
    )
  })

  it("renders disabled switch with concise reason copy when unsupported", () => {
    const first = renderWithQuery(
      <DesktopStartupSettings
        initialStatus={{
          supported: false,
          enabled: false,
          requiresApproval: false,
          disabledBySystem: false,
          canOpenOsSettings: false,
          unsupportedReason: "uninstalled_location",
        }}
      />,
    )
    const firstSwitch = screen.getByTestId(tid.settingsDesktopStartupSwitch)
    expect(firstSwitch).toHaveAttribute("aria-disabled", "true")
    expect(firstSwitch).toHaveAttribute("data-disabled", "")
    expect(screen.getByTestId(tid.settingsDesktopStartupStatus)).toHaveTextContent(
      "Move Alook to Applications to enable launch at login.",
    )
    expect(screen.queryByTestId(tid.settingsDesktopStartupOpenSettings)).toBeNull()
    first.unmount()

    const second = renderWithQuery(
      <DesktopStartupSettings
        initialStatus={{
          supported: false,
          enabled: false,
          requiresApproval: false,
          disabledBySystem: false,
          canOpenOsSettings: false,
          unsupportedReason: "shell_outdated",
        }}
      />,
    )
    expect(screen.getByTestId(tid.settingsDesktopStartupSwitch)).toHaveAttribute(
      "aria-disabled",
      "true",
    )
    expect(screen.getByTestId(tid.settingsDesktopStartupStatus)).toHaveTextContent(
      "Update the Alook desktop app to enable launch at login.",
    )
    second.unmount()

    renderWithQuery(
      <DesktopStartupSettings
        initialStatus={{
          supported: false,
          enabled: false,
          requiresApproval: false,
          disabledBySystem: false,
          canOpenOsSettings: false,
          unsupportedReason: "dev_build",
        }}
      />,
    )
    expect(screen.getByTestId(tid.settingsDesktopStartupStatus)).toHaveTextContent(
      "Launch at login isn't available in this version of Alook.",
    )
  })

  it("reports 0-PII client error and shows clean toast when openSystemSettings fails", async () => {
    const user = setupUser()
    const status = makeStatus({
      enabled: false,
      requiresApproval: true,
      canOpenOsSettings: true,
    })
    let rejectOpen!: (err: Error) => void
    const controller: DesktopAutostartController = {
      getStatus: vi.fn(async () => status),
      setEnabled: vi.fn(async () => status),
      openSystemSettings: vi.fn(
        () => new Promise<void>((_resolve, reject) => {
          rejectOpen = reject
        }),
      ),
    }

    renderWithQuery(
      <DesktopStartupSettings controller={controller} initialStatus={status} />,
    )

    await user.click(screen.getByTestId(tid.settingsDesktopStartupOpenSettings))
    expect(screen.getByTestId(tid.settingsDesktopStartupOpenSettings)).toHaveTextContent(
      "Opening…",
    )
    rejectOpen(new Error("autostart_settings_unavailable"))

    await waitFor(() => {
      expect(mocks.reportClientError).toHaveBeenCalledWith(
        expect.any(Error),
        expect.objectContaining({
          kind: "native_exception",
          boundary: "desktop_autostart_open_settings",
          code: "autostart_open_settings_failed",
        }),
      )
    })
    expect(mocks.toastApiError).toHaveBeenCalledWith(null, "Couldn't open System Settings.")
  })

  it("rolls back switch state, reports 0-PII client error, and shows clean toast on toggle failure", async () => {
    const user = setupUser()
    const status = makeStatus({ enabled: false })
    const controller: DesktopAutostartController = {
      getStatus: vi.fn(async () => status),
      setEnabled: vi.fn(async () => {
        throw new Error("autostart_write_failed")
      }),
      openSystemSettings: vi.fn(async () => {
        throw new Error("autostart_settings_unavailable")
      }),
    }

    renderWithQuery(
      <DesktopStartupSettings controller={controller} initialStatus={status} />,
    )

    const toggle = screen.getByTestId(tid.settingsDesktopStartupSwitch)
    await user.click(toggle)

    await waitFor(() => {
      expect(mocks.reportClientError).toHaveBeenCalledWith(
        expect.any(Error),
        expect.objectContaining({
          kind: "native_exception",
          boundary: "desktop_autostart_set_enabled",
          code: "autostart_toggle_failed",
        }),
      )
    })
    expect(mocks.toastApiError).toHaveBeenCalledWith(null, "Couldn't update launch at login.")
    expect(toggle).toHaveAttribute("aria-checked", "false")
  })

  it("shows localized toast copy for structured TauriCommandError on autostart toggle and open settings", async () => {
    const user = setupUser()
    const status = makeStatus({ enabled: false, requiresApproval: true, canOpenOsSettings: true })
    const controller: DesktopAutostartController = {
      getStatus: vi.fn(async () => status),
      setEnabled: vi.fn(async () => {
        throw { code: "autostart_unavailable", message: "Could not update launch at login right now." }
      }),
      openSystemSettings: vi.fn(async () => {
        throw {
          code: "autostart_settings_unavailable",
          message: "Could not open Login Items settings on this platform.",
        }
      }),
    }

    renderWithQuery(<DesktopStartupSettings controller={controller} initialStatus={status} />)

    await user.click(screen.getByTestId(tid.settingsDesktopStartupSwitch))
    await waitFor(() => {
      expect(mocks.toastApiError).toHaveBeenCalledWith(
        null,
        "Could not update launch at login right now.",
      )
    })

    await user.click(screen.getByTestId(tid.settingsDesktopStartupOpenSettings))
    await waitFor(() => {
      expect(mocks.toastApiError).toHaveBeenCalledWith(
        null,
        "Could not open Login Items settings on this platform.",
      )
    })
  })

  it("deduplicates paired visibilitychange and focus events and syncs external OS approval", async () => {
    const initial = makeStatus({
      enabled: false,
      requiresApproval: true,
      canOpenOsSettings: true,
    })
    const mock = makeController(initial)

    renderWithQuery(
      <DesktopStartupSettings controller={mock.controller} initialStatus={initial} />,
    )
    expect(screen.getByTestId(tid.settingsDesktopStartupOpenSettings)).toBeInTheDocument()

    mock.setNext(makeStatus({
      enabled: true,
      requiresApproval: false,
      canOpenOsSettings: true,
    }))

    await act(async () => {
      document.dispatchEvent(new Event("visibilitychange"))
      window.dispatchEvent(new Event("focus"))
    })

    await waitFor(() => {
      expect(mock.getStatus).toHaveBeenCalledTimes(1)
      expect(screen.getByTestId(tid.settingsDesktopStartupSwitch)).toHaveAttribute("aria-checked", "true")
    })
    expect(screen.queryByTestId(tid.settingsDesktopStartupOpenSettings)).toBeNull()
  })
})

describe("UserSettings Advanced Startup tab integration", () => {
  const baseProps = {
    onClose: () => {},
    userId: "user-1",
    userName: "Gus",
    userEmail: "gus@alook.ai",
    aboutMe: "",
    avatar: "Gus",
    statusEmoji: null,
    statusText: null,
    onSave: () => {},
    onAccountDeleted: async () => {},
    billingEnabled: true,
    webVersion: "26.12.2903",
  }

  it("shows Startup tab on Desktop, mounts DesktopStartupSettings, and stops probes when switching tabs", async () => {
    const user = setupUser()
    const status = makeStatus({ enabled: false })
    const mock = makeController(status)

    renderWithQuery(
      <UserSettings
        {...baseProps}
        initialTab="startup"
        desktopStartupEnabled
        computerUseEnabled={false}
        desktopAutostartController={mock.controller}
        desktopAutostartInitialStatus={status}
      />,
    )

    const subTabList = screen.getByRole("tablist", { name: "Advanced sections" })
    expect(within(subTabList).getByRole("tab", { name: "Startup" })).toHaveAttribute(
      "aria-selected",
      "true",
    )
    expect(screen.getByTestId(tid.settingsDesktopStartupPanel)).toBeInTheDocument()

    await user.click(screen.getByTestId(tid.settingsTab("profile")))
    await act(async () => {
      window.dispatchEvent(new Event("focus"))
      document.dispatchEvent(new Event("visibilitychange"))
    })
    expect(mock.getStatus).not.toHaveBeenCalled()
  })

  it("hides Startup tab completely on Web/Mobile and falls back initialTab='startup' to Storage", () => {
    renderWithQuery(
      <UserSettings
        {...baseProps}
        initialTab="startup"
        desktopStartupEnabled={false}
        computerUseEnabled={false}
      />,
    )

    const subTabList = screen.getByRole("tablist", { name: "Advanced sections" })
    expect(within(subTabList).queryByRole("tab", { name: "Startup" })).toBeNull()
    expect(within(subTabList).getByRole("tab", { name: "Storage" })).toHaveAttribute(
      "aria-selected",
      "true",
    )
    expect(screen.queryByTestId(tid.settingsDesktopStartupPanel)).toBeNull()
  })
})
