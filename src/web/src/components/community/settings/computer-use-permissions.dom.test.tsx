import React from "react"
import { QueryClient, QueryClientProvider } from "@tanstack/react-query"
import { afterEach, describe, expect, it, vi } from "vitest"
import { act, fireEvent, render as renderDom, screen, setupUser, waitFor, within } from "@/test/react-dom-harness"
import {
  isMacosDesktopRuntime,
  type ComputerPermissionsController,
  type ComputerPermissionsStatus,
} from "@/lib/computer-permissions"
import { tid } from "@/lib/community/testids"
import { ComputerUsePermissions } from "./computer-use-permissions"
import { UserSettings } from "./user-settings"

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

function makeStatus(overrides: Partial<ComputerPermissionsStatus> = {}): ComputerPermissionsStatus {
  return {
    supported: true,
    accessibility: "denied",
    screenRecording: "denied",
    helperBundled: true,
    ...overrides,
  }
}

function renderPermissions(
  overrides: Partial<ComputerPermissionsStatus> = {},
  extra: { controller?: ComputerPermissionsController; initialResetDialogOpen?: boolean } = {},
) {
  const status = makeStatus(overrides)
  const mock = makeController(status)
  const view = renderWithQuery(
    <ComputerUsePermissions
      controller={extra.controller ?? mock.controller}
      initialStatus={status}
      initialResetDialogOpen={extra.initialResetDialogOpen}
    />,
  )
  return { mock, status, view }
}

function makeController(initial: ComputerPermissionsStatus): {
  controller: ComputerPermissionsController
  setNext: (next: ComputerPermissionsStatus) => void
  getStatus: ReturnType<typeof vi.fn>
  openSystemSettings: ReturnType<typeof vi.fn>
  resetPermissions: ReturnType<typeof vi.fn>
} {
  let current = initial
  const getStatus = vi.fn(async () => current)
  const openSystemSettings = vi.fn(async () => undefined)
  const resetPermissions = vi.fn(async () => {
    current = { ...current, accessibility: "denied", screenRecording: "denied" }
    return current
  })
  return {
    controller: { getStatus, openSystemSettings, resetPermissions },
    setNext: (next) => { current = next },
    getStatus,
    openSystemSettings,
    resetPermissions,
  }
}

afterEach(() => {
  vi.useRealTimers()
  vi.unstubAllGlobals()
  Reflect.deleteProperty(window, "__TAURI__")
  Reflect.deleteProperty(window, "__ALOOK_NATIVE_RUNTIME__")
})

describe("isMacosDesktopRuntime", () => {
  it("returns true only on macOS Desktop Tauri and false on Web, Windows, Linux, iOS, and Android", () => {
    const origNav = window.navigator
    const stubPlatform = (ua: string, platform: string, tauri: boolean, formFactor?: "desktop" | "mobile") => {
      if (tauri) (window as unknown as Record<string, unknown>).__TAURI__ = {}
      else Reflect.deleteProperty(window, "__TAURI__")
      if (formFactor) (window as unknown as Record<string, unknown>).__ALOOK_NATIVE_RUNTIME__ = { formFactor }
      else Reflect.deleteProperty(window, "__ALOOK_NATIVE_RUNTIME__")
      Object.defineProperty(window, "navigator", {
        configurable: true,
        value: { userAgent: ua, platform, maxTouchPoints: 0 },
      })
    }
    try {
      stubPlatform("Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7)", "MacIntel", true, "desktop")
      expect(isMacosDesktopRuntime()).toBe(true)

      stubPlatform("Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7)", "MacIntel", false)
      expect(isMacosDesktopRuntime()).toBe(false)

      stubPlatform("Mozilla/5.0 (Windows NT 10.0; Win64; x64)", "Win32", true, "desktop")
      expect(isMacosDesktopRuntime()).toBe(false)

      stubPlatform("Mozilla/5.0 (X11; Linux x86_64)", "Linux x86_64", true, "desktop")
      expect(isMacosDesktopRuntime()).toBe(false)

      stubPlatform("Mozilla/5.0 (iPhone; CPU iPhone OS 18_0)", "iPhone", true, "mobile")
      expect(isMacosDesktopRuntime()).toBe(false)

      stubPlatform("Mozilla/5.0 (Linux; Android 15)", "Linux armv8l", true, "mobile")
      expect(isMacosDesktopRuntime()).toBe(false)
    } finally {
      Object.defineProperty(window, "navigator", { configurable: true, value: origNav })
    }
  })
})

describe("ComputerUsePermissions", () => {
  it("renders 3 StepNumber steps across not-granted, mixed, and granted states and opens System Settings", async () => {
    const user = setupUser()
    const mock = makeController({
      supported: true,
      accessibility: "denied",
      screenRecording: "denied",
      helperBundled: true,
    })

    const view = renderWithQuery(<ComputerUsePermissions controller={mock.controller} />)
    await waitFor(() => {
      expect(screen.getByText("Allow Accessibility")).toBeInTheDocument()
    })

    const stepStates = () =>
      Array.from(view.container.querySelectorAll('[data-slot="step-number"]')).map((el) =>
        el.getAttribute("data-state"),
      )

    // Neither granted: Step 1 active, Step 2 pending (still clickable), Step 3 pending.
    expect(stepStates()).toEqual(["active", "pending", "pending"])
    expect(
      screen.getByText(
        (_, node) =>
          node?.tagName === "P"
          && node.textContent?.startsWith("Turn on Alook Computer Use so your assistant can read") === true,
      ),
    ).toBeInTheDocument()
    expect(
      screen.getByText(
        (_, node) =>
          node?.tagName === "P"
          && node.textContent?.startsWith("Turn on Alook Computer Use so your assistant can capture") === true,
      ),
    ).toBeInTheDocument()
    const openButtons = screen.getAllByRole("button", { name: /Open System Settings/i })
    expect(openButtons).toHaveLength(2)

    await user.click(openButtons[0]!)
    expect(mock.openSystemSettings).toHaveBeenCalledWith("accessibility")
    await user.click(openButtons[1]!)
    expect(mock.openSystemSettings).toHaveBeenCalledWith("screen_recording")

    // Returning to Alook (window focus) auto-refreshes -> mixed state (Step 1 done, Step 2 active).
    mock.setNext({
      supported: true,
      accessibility: "granted",
      screenRecording: "denied",
      helperBundled: true,
    })
    await act(async () => {
      window.dispatchEvent(new Event("focus"))
    })
    await waitFor(() => {
      expect(stepStates()).toEqual(["done", "active", "pending"])
    })
    expect(screen.getAllByRole("button", { name: /Open System Settings/i })).toHaveLength(1)
    expect(
      screen.getByText(
        (_, node) =>
          node?.tagName === "P"
          && node.textContent
            === "Turn on Alook Computer Use in System Settings, then switch back here — status updates automatically.",
      ),
    ).toBeInTheDocument()

    // Both granted -> manual Refresh status transitions all 3 steps to done and shows Ready to use.
    mock.setNext({
      supported: true,
      accessibility: "granted",
      screenRecording: "granted",
      helperBundled: true,
    })
    await user.click(screen.getByRole("button", { name: /Refresh status/i }))
    await waitFor(() => {
      expect(stepStates()).toEqual(["done", "done", "done"])
    })
    expect(screen.getByText("Ready to use")).toBeInTheDocument()
    expect(screen.queryByRole("button", { name: /Open System Settings/i })).toBeNull()
  })

  it("does not deadlock the reset ConfirmDialog when window focus fires mid-reset", async () => {
    const user = setupUser()
    let resolveReset!: (value: ComputerPermissionsStatus) => void
    const getStatus = vi.fn(async () => ({
      supported: true,
      accessibility: "granted" as const,
      screenRecording: "granted" as const,
      helperBundled: true,
    }))
    const resetPermissions = vi.fn(
      () => new Promise<ComputerPermissionsStatus>((resolve) => { resolveReset = resolve }),
    )

    renderWithQuery(
      <ComputerUsePermissions
        controller={{
          getStatus,
          openSystemSettings: vi.fn(async () => undefined),
          resetPermissions,
        }}
        initialStatus={{ supported: true, accessibility: "granted", screenRecording: "granted", helperBundled: true }}
      />,
    )

    await user.click(screen.getByRole("button", { name: /Reset permissions/i }))
    const dialog = await screen.findByRole("alertdialog")
    await user.click(within(dialog).getByRole("button", { name: "Reset permissions" }))

    // Fire focus mid-reset: refresh must be skipped and reset completion must still close & unlock dialog.
    await act(async () => {
      window.dispatchEvent(new Event("focus"))
    })
    expect(getStatus).not.toHaveBeenCalled()

    await act(async () => {
      resolveReset({ supported: true, accessibility: "denied", screenRecording: "denied", helperBundled: true })
    })
    await waitFor(() => {
      expect(screen.queryByRole("alertdialog")).toBeNull()
    })
    expect(screen.getByRole("button", { name: /Reset permissions/i })).not.toBeDisabled()
  })

  it("deduplicates paired visibilitychange and focus events into a single status check", async () => {
    const mock = makeController({
      supported: true,
      accessibility: "denied",
      screenRecording: "denied",
      helperBundled: false,
    })

    renderWithQuery(
      <ComputerUsePermissions
        controller={mock.controller}
        initialStatus={{ supported: true, accessibility: "denied", screenRecording: "denied", helperBundled: false }}
      />,
    )

    // Unbundled dev copy honestly references "Alook" instead of "Alook Computer Use".
    expect(screen.getByText((_, node) => node?.textContent === "Turn on Alook in System Settings, then switch back here — status updates automatically.")).toBeInTheDocument()

    await act(async () => {
      document.dispatchEvent(new Event("visibilitychange"))
      window.dispatchEvent(new Event("focus"))
    })
    await waitFor(() => {
      expect(mock.getStatus).toHaveBeenCalledTimes(1)
    })
  })

  it("requires AlertDialog confirmation before resetting permissions", async () => {
    const user = setupUser()
    const { mock } = renderPermissions({ accessibility: "granted", screenRecording: "granted" })

    await user.click(screen.getByRole("button", { name: /Reset permissions/i }))
    const dialog = await screen.findByRole("alertdialog")
    expect(within(dialog).getByText("Reset Computer Use permissions?")).toBeInTheDocument()

    // Canceling must NOT invoke resetPermissions.
    await user.click(within(dialog).getByRole("button", { name: "Cancel" }))
    expect(mock.resetPermissions).not.toHaveBeenCalled()

    // Confirming invokes resetPermissions and updates status.
    await user.click(screen.getByRole("button", { name: /Reset permissions/i }))
    const confirmDialog = await screen.findByRole("alertdialog")
    await user.click(within(confirmDialog).getByRole("button", { name: "Reset permissions" }))
    await waitFor(() => {
      expect(mock.resetPermissions).toHaveBeenCalledTimes(1)
    })
    expect(screen.getAllByRole("button", { name: /Open System Settings/i })).toHaveLength(2)
  })

  it("polls boundedly after opening System Settings and stops once granted or after 60s", async () => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "setInterval", "clearInterval", "Date"] })
    const { mock, view } = renderPermissions()

    const openButtons = screen.getAllByRole("button", { name: /Open System Settings/i })
    await act(async () => {
      fireEvent.click(openButtons[0]!)
      await Promise.resolve()
    })
    expect(mock.openSystemSettings).toHaveBeenCalledWith("accessibility")
    expect(mock.getStatus).toHaveBeenCalledTimes(0)

    // Still denied on first poll tick -> no premature Reset hint yet.
    await act(async () => {
      await vi.advanceTimersByTimeAsync(1_500)
    })
    expect(mock.getStatus).toHaveBeenCalledTimes(1)
    expect(screen.queryByText(/Already turned on in System Settings/i)).toBeNull()

    // Grant Accessibility on second poll tick -> updates live and stops polling immediately.
    mock.setNext(makeStatus({ accessibility: "granted" }))
    await act(async () => {
      await vi.advanceTimersByTimeAsync(1_500)
    })
    expect(mock.getStatus).toHaveBeenCalledTimes(2)
    expect(screen.getByText("Granted")).toBeInTheDocument()

    // No further polls after the target permission is granted.
    await act(async () => {
      await vi.advanceTimersByTimeAsync(10_000)
    })
    expect(mock.getStatus).toHaveBeenCalledTimes(2)

    // Open Screen Recording and keep it denied -> polling stops automatically at the 60s bound.
    const scButton = screen.getByRole("button", { name: /Open System Settings/i })
    await act(async () => {
      fireEvent.click(scButton)
      await Promise.resolve()
    })
    await act(async () => {
      await vi.advanceTimersByTimeAsync(75_000)
    })
    const countAfterCap = mock.getStatus.mock.calls.length
    expect(countAfterCap).toBeGreaterThanOrEqual(40)
    await act(async () => {
      await vi.advanceTimersByTimeAsync(15_000)
    })
    expect(mock.getStatus).toHaveBeenCalledTimes(countAfterCap)

    view.unmount()
  })

  it("shows a calm Reset hint when Accessibility stays denied after opening settings, and clears on reset or grant", async () => {
    const user = setupUser()
    renderPermissions()

    expect(screen.queryByText(/Already turned on in System Settings/i)).toBeNull()

    // Open Accessibility settings, then return while still denied -> inline Reset hint appears.
    const openButtons = screen.getAllByRole("button", { name: /Open System Settings/i })
    await user.click(openButtons[0]!)
    await act(async () => {
      window.dispatchEvent(new Event("focus"))
    })
    await waitFor(() => {
      expect(screen.getByText(/Already turned on in System Settings/i)).toBeInTheDocument()
    })

    // Confirming Reset clears the hint and names Alook Computer Use in the dialog.
    await user.click(screen.getByRole("button", { name: /Reset permissions/i }))
    const dialog = await screen.findByRole("alertdialog")
    expect(within(dialog).getByText(/Alook Computer Use so you can grant them fresh/i)).toBeInTheDocument()
    await user.click(within(dialog).getByRole("button", { name: "Reset permissions" }))
    await waitFor(() => {
      expect(screen.queryByText(/Already turned on in System Settings/i)).toBeNull()
    })
  })

  it("shows the Reset hint after 4 denied poll ticks (6s) without focus and clears it once Accessibility is granted", async () => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "setInterval", "clearInterval", "Date"] })
    const { mock, view } = renderPermissions()

    const openButtons = screen.getAllByRole("button", { name: /Open System Settings/i })
    await act(async () => {
      fireEvent.click(openButtons[0]!)
      await Promise.resolve()
    })

    // Ticks 1..3 (4.5s) keep hint hidden.
    await act(async () => {
      await vi.advanceTimersByTimeAsync(4_500)
    })
    expect(mock.getStatus).toHaveBeenCalledTimes(3)
    expect(screen.queryByText(/Already turned on in System Settings/i)).toBeNull()

    // Tick 4 (6s) triggers the inline Reset hint without requiring a focus event.
    await act(async () => {
      await vi.advanceTimersByTimeAsync(1_500)
    })
    expect(mock.getStatus).toHaveBeenCalledTimes(4)
    expect(screen.getByText(/Already turned on in System Settings/i)).toBeInTheDocument()

    // Granting Accessibility on the next tick clears the hint and stops polling.
    mock.setNext(makeStatus({ accessibility: "granted" }))
    await act(async () => {
      await vi.advanceTimersByTimeAsync(1_500)
    })
    expect(mock.getStatus).toHaveBeenCalledTimes(5)
    expect(screen.queryByText(/Already turned on in System Settings/i)).toBeNull()
    expect(screen.getByText("Granted")).toBeInTheDocument()

    view.unmount()
  })

  it("disables overlapping Open and Reset clicks while openSystemSettings is in flight and ignores stale open after Reset", async () => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "setInterval", "clearInterval", "Date"] })
    let resolveOpen!: () => void
    const getStatus = vi.fn(async () => makeStatus())
    const openSystemSettings = vi.fn(() => new Promise<void>((resolve) => { resolveOpen = resolve }))
    const resetPermissions = vi.fn(async () => makeStatus())
    const controller = { getStatus, openSystemSettings, resetPermissions }

    // Case 1: overlapping Open clicks & Reset button disabled while opening.
    const { view: view1 } = renderPermissions({}, { controller })

    const openButtons = screen.getAllByRole("button", { name: /Open System Settings/i })
    await act(async () => {
      fireEvent.click(openButtons[0]!)
    })
    expect(openSystemSettings).toHaveBeenCalledTimes(1)
    expect(openButtons[0]).toBeDisabled()
    expect(openButtons[1]).toBeDisabled()
    expect(screen.getByRole("button", { name: /Reset permissions/i })).toBeDisabled()

    await act(async () => {
      fireEvent.click(openButtons[1]!)
    })
    expect(openSystemSettings).toHaveBeenCalledTimes(1)

    await act(async () => {
      resolveOpen()
      await Promise.resolve()
    })
    expect(screen.getByRole("button", { name: /Reset permissions/i })).not.toBeDisabled()
    view1.unmount()

    // Case 2: confirmReset runs while an earlier openSystemSettings is still pending;
    // when the stale open resolves afterwards, it must NOT start polling or arm the Reset hint.
    openSystemSettings.mockClear()
    getStatus.mockClear()
    let resolveStaleOpen!: () => void
    openSystemSettings.mockImplementationOnce(
      () => new Promise<void>((resolve) => { resolveStaleOpen = resolve }),
    )

    const { view: view2 } = renderPermissions({}, { controller, initialResetDialogOpen: true })

    // Start openSystemSettings via Accessibility button before confirming the already-open Reset dialog.
    const openBtns2 = screen.getAllByRole("button", { name: /Open System Settings/i, hidden: true })
    await act(async () => {
      fireEvent.click(openBtns2[0]!)
    })
    expect(openSystemSettings).toHaveBeenCalledTimes(1)

    const dialog = screen.getByRole("alertdialog")
    await act(async () => {
      fireEvent.click(within(dialog).getByRole("button", { name: "Reset permissions" }))
      await Promise.resolve()
    })
    expect(resetPermissions).toHaveBeenCalledTimes(1)

    // Resolve the stale openSystemSettings after Reset completed -> must NOT start polling or show hint.
    await act(async () => {
      resolveStaleOpen()
      await Promise.resolve()
    })
    await act(async () => {
      await vi.advanceTimersByTimeAsync(9_000)
    })
    expect(getStatus).not.toHaveBeenCalled()
    expect(screen.queryByText(/Already turned on in System Settings/i)).toBeNull()

    view2.unmount()
  })
})

describe("UserSettings Advanced switch-tab integration", () => {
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
    webVersion: "0.1.110",
  }

  it("renders lean sidebar and Storage | Automation | Computer Use switch-tab with shared footer on macOS Desktop", async () => {
    const user = setupUser()
    const mock = makeController({
      supported: true,
      accessibility: "granted",
      screenRecording: "denied",
      helperBundled: true,
    })

    renderWithQuery(
      <UserSettings
        {...baseProps}
        initialTab="computer_use"
        computerUseEnabled
        computerPermissionsController={mock.controller}
        computerPermissionsInitialStatus={{
          supported: true,
          accessibility: "granted",
          screenRecording: "denied",
          helperBundled: true,
        }}
      />,
    )

    // Lean sidebar: no standalone Automation or Computer Use nav tabs.
    expect(screen.getByTestId(tid.settingsTab("advanced"))).toBeInTheDocument()
    expect(screen.queryByTestId(tid.settingsTab("automation"))).toBeNull()
    expect(screen.queryByTestId(tid.settingsTab("computer-use"))).toBeNull()

    const subTabList = screen.getByRole("tablist", { name: "Advanced sections" })
    expect(subTabList).toHaveAttribute("data-orientation", "horizontal")
    expect(within(subTabList).getByRole("tab", { name: "Storage" })).toBeInTheDocument()
    expect(within(subTabList).getByRole("tab", { name: "Automation" })).toBeInTheDocument()
    expect(within(subTabList).getByRole("tab", { name: "Computer Use" })).toHaveAttribute("aria-selected", "true")

    // Shared version footer visible on Computer Use, Automation, and Storage.
    expect(screen.getByTestId(tid.settingsWebVersion)).toHaveTextContent("Web v0.1.110")

    await user.click(within(subTabList).getByRole("tab", { name: "Automation" }))
    expect(screen.getByTestId("mock-automation-settings")).toBeInTheDocument()
    expect(screen.getByTestId(tid.settingsWebVersion)).toHaveTextContent("Web v0.1.110")

    await user.click(within(subTabList).getByRole("tab", { name: "Storage" }))
    expect(screen.getByText("Device cache")).toBeInTheDocument()
    expect(screen.getByTestId(tid.settingsWebVersion)).toHaveTextContent("Web v0.1.110")
  })

  it("hides Computer Use on non-macOS and maps legacy initialTab='automation' into Advanced > Automation", () => {
    renderWithQuery(
      <UserSettings
        {...baseProps}
        initialTab="automation"
        computerUseEnabled={false}
      />,
    )

    const subTabList = screen.getByRole("tablist", { name: "Advanced sections" })
    expect(within(subTabList).getByRole("tab", { name: "Storage" })).toBeInTheDocument()
    expect(within(subTabList).getByRole("tab", { name: "Automation" })).toHaveAttribute("aria-selected", "true")
    expect(within(subTabList).queryByRole("tab", { name: "Computer Use" })).toBeNull()
    expect(screen.getByTestId("mock-automation-settings")).toBeInTheDocument()
  })

  it("falls back to Storage when initialTab='computer_use' on non-macOS", () => {
    renderWithQuery(
      <UserSettings
        {...baseProps}
        initialTab="computer_use"
        computerUseEnabled={false}
      />,
    )

    const subTabList = screen.getByRole("tablist", { name: "Advanced sections" })
    expect(within(subTabList).getByRole("tab", { name: "Storage" })).toHaveAttribute("aria-selected", "true")
    expect(within(subTabList).queryByRole("tab", { name: "Computer Use" })).toBeNull()
  })

  it("unmounts ComputerUsePermissions when switching away to another settings tab so focus does not probe in background", async () => {
    const user = setupUser()
    const mock = makeController({
      supported: true,
      accessibility: "granted",
      screenRecording: "denied",
      helperBundled: true,
    })

    renderWithQuery(
      <UserSettings
        {...baseProps}
        initialTab="computer_use"
        computerUseEnabled
        computerPermissionsController={mock.controller}
        computerPermissionsInitialStatus={{
          supported: true,
          accessibility: "granted",
          screenRecording: "denied",
          helperBundled: true,
        }}
      />,
    )

    expect(screen.getByText("Allow Accessibility")).toBeInTheDocument()

    await user.click(screen.getByTestId(tid.settingsTab("profile")))
    await act(async () => {
      window.dispatchEvent(new Event("focus"))
      document.dispatchEvent(new Event("visibilitychange"))
    })
    expect(mock.getStatus).not.toHaveBeenCalled()
  })
})
