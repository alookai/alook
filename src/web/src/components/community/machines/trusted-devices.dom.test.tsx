import React from "react"
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest"
import { QueryClient, QueryClientProvider } from "@tanstack/react-query"
import { OWNER_ALL_DELEGATABLE_SCOPES } from "@alook/shared/owner-auth"
import { act, fireEvent, render, waitFor } from "@/test/react-dom-harness"
import { createOwnerKeyFixture, type OwnerKeyFixture } from "@/test/owner-auth-fixtures"
import {
  clearDesktopOwnerAuthCaches,
  resetOwnerStubForTest,
  setAccountProtectionEnabled,
} from "@/lib/owner-auth/egress-stub"
import {
  dispatchIncomingOwnerSecurityBlockFrame,
  resetOwnerSecurityBlocks,
  syncOwnerSecurityBlocksAccount,
} from "@/lib/owner-auth/security-blocks"
import {
  detectDeviceLabel,
  fetchOwnerSecurityServer,
  getCachedOwnerSecurityServer,
  inferTrustedDeviceKind,
  refreshDesktopPrimaryAndCrl,
  resolveDesktopViewerRole,
  resolveVerifiedOwnerRoot,
  syncDesktopInventorySnapshot,
  useOwnerSecurityInventory,
  useVerifiedOwnerRoot,
  type TrustedDeviceItem,
} from "@/hooks/community/use-owner-security-inventory"
import {
  DesktopApprovalPrompt,
  DeviceApprovalRequestDialog,
  DeviceProtectionHelpDialog,
  formatMatchCode,
} from "./trusted-devices-dialogs"
import { TrustedDevicesSection, TrustedDevicesTab } from "./trusted-devices-section"

const mocks = vi.hoisted(() => ({
  apiFetch: vi.fn(),
  trackAnalyticsEvent: vi.fn(),
  emitOwnerAuthRequired: vi.fn(),
  toastSuccess: vi.fn(),
  toastWarning: vi.fn(),
  toastError: vi.fn(),
  isTauri: false,
  isDesktop: false,
  desktopAvailable: false,
  getDesktopOwnerState: vi.fn(),
  revokeDeviceOnDesktop: vi.fn(),
  prepareDesktopPrimarySetup: vi.fn(),
  commitPrimaryOnDesktop: vi.fn(),
  getStoredDeviceAuth: vi.fn(),
  clearStoredDeviceCert: vi.fn(async () => undefined),
  profileViewerId: "u-1" as string | null,
}))

vi.mock("sonner", () => ({
  toast: { success: mocks.toastSuccess, warning: mocks.toastWarning, error: mocks.toastError },
}))

vi.mock("@alook/shared/mode", async (importOriginal) => ({
  ...await importOriginal<typeof import("@alook/shared/mode")>(),
  isTauri: () => mocks.isTauri,
  isDesktop: () => mocks.isDesktop,
}))

vi.mock("@/lib/api/client", async (importOriginal) => ({
  ...await importOriginal<typeof import("@/lib/api/client")>(),
  apiFetch: mocks.apiFetch,
}))

vi.mock("@/lib/analytics-foundation", async (importOriginal) => ({
  ...await importOriginal<typeof import("@/lib/analytics-foundation")>(),
  trackAnalyticsEvent: mocks.trackAnalyticsEvent,
}))

vi.mock("@/lib/owner-auth/egress-stub", async (importOriginal) => ({
  ...await importOriginal<typeof import("@/lib/owner-auth/egress-stub")>(),
  emitOwnerAuthRequired: mocks.emitOwnerAuthRequired,
}))

vi.mock("@/lib/owner-auth/owner-signer", async (importOriginal) => ({
  ...await importOriginal<typeof import("@/lib/owner-auth/owner-signer")>(),
  isDesktopOwnerAuthAvailable: () => mocks.desktopAvailable,
  getDesktopOwnerState: mocks.getDesktopOwnerState,
  revokeDeviceOnDesktop: mocks.revokeDeviceOnDesktop,
  prepareDesktopPrimarySetup: mocks.prepareDesktopPrimarySetup,
  commitPrimaryOnDesktop: mocks.commitPrimaryOnDesktop,
  bootstrapLocalDaemonOwnerTrust: vi.fn(async () => ({ status: "bootstrapped" })),
  resolveCurrentOwnerHandle: vi.fn(() => "@gus#1813"),
}))

vi.mock("@/lib/owner-auth/device-auth", async (importOriginal) => ({
  ...await importOriginal<typeof import("@/lib/owner-auth/device-auth")>(),
  getStoredDeviceAuth: mocks.getStoredDeviceAuth,
  clearStoredDeviceCert: mocks.clearStoredDeviceCert,
}))

vi.mock("@/stores/community/ws", () => ({
  useCommunityWsStore: (selector: (s: { profileViewerId: string | null }) => unknown) =>
    selector({ profileViewerId: mocks.profileViewerId }),
}))

const origUA = navigator.userAgent
const setUA = (ua: string) => Object.defineProperty(navigator, "userAgent", { configurable: true, value: ua })

let primaryKey: OwnerKeyFixture
let otherKey: OwnerKeyFixture

beforeAll(async () => {
  primaryKey = await createOwnerKeyFixture("u-1")
  otherKey = await createOwnerKeyFixture("u-1")
})

const SAMPLE_DEVICES: readonly TrustedDeviceItem[] = [
  {
    deviceKeyId: "k-phone-1",
    deviceLabel: "Safari on iPhone",
    kind: "phone",
    lastUsedLabel: "Last used 2h ago",
    current: true,
  },
  {
    deviceKeyId: "k-browser-2",
    deviceLabel: "Chrome on Mac",
    kind: "browser",
    lastUsedLabel: "Last used 1d ago",
    needsUpdate: true,
  },
]

function renderWithQc(node: React.ReactElement) {
  const qc = new QueryClient({ defaultOptions: { queries: { retry: false } } })
  const view = render(<QueryClientProvider client={qc}>{node}</QueryClientProvider>)
  return { qc, view }
}

describe("Trusted Devices UI, blocking modal, and single-primary inventory hook", () => {
  beforeEach(() => {
    vi.clearAllMocks()
    mocks.isTauri = false
    mocks.isDesktop = false
    mocks.desktopAvailable = false
    mocks.profileViewerId = "u-1"
    mocks.getDesktopOwnerState.mockResolvedValue(null)
    mocks.getStoredDeviceAuth.mockResolvedValue(null)
    clearDesktopOwnerAuthCaches()
    resetOwnerStubForTest()
  })

  afterEach(() => {
    setUA(origUA)
  })

  it("formats match codes, infers device kinds, and detects labels across browsers", () => {
    expect(formatMatchCode("482917")).toBe("482 917")
    expect(formatMatchCode("482-917")).toBe("482 917")
    expect(formatMatchCode("pending")).toBe("pending")
    expect(inferTrustedDeviceKind("Safari on iPhone")).toBe("phone")
    expect(inferTrustedDeviceKind("MacBook Pro")).toBe("computer")
    expect(inferTrustedDeviceKind("Chrome on Mac")).toBe("browser")
    expect(detectDeviceLabel(true).length).toBeGreaterThan(0)
    expect(detectDeviceLabel(false).length).toBeGreaterThan(0)
    for (const [ua, label] of [
      ["Mozilla/5.0 (Macintosh; Intel Mac OS X) Edg/120.0", "Edge"],
      ["Mozilla/5.0 (Windows NT 10.0) Firefox/121.0", "Firefox"],
      ["Mozilla/5.0 (Linux) Chrome/121.0", "Chrome"],
      ["Mozilla/5.0 (Macintosh) Version/17 Safari/605.1", "Safari"],
    ] as const) {
      setUA(ua)
      expect(detectDeviceLabel()).toContain(label)
    }
  })

  it(
    "renders TrustedDevicesSection with zero dividers, no inline verify card, and Make this my main computer",
    async () => {
    const onRemove = vi.fn()
    const onSwitch = vi.fn()
    const onHelp = vi.fn()

    const view = render(
      <TrustedDevicesSection
        primaryDevice={{ deviceLabel: "MacBook Pro", current: true }}
        trustedDevices={SAMPLE_DEVICES}
        viewerRole="main_computer"
        onRemoveDevice={onRemove}
        onSwitchToThisComputer={onSwitch}
        onOpenHowItWorks={onHelp}
      />,
    )
    expect(view.container.querySelectorAll("hr, [data-slot='separator']").length).toBe(0)
    expect(view.queryByRole("button", { name: "Verify this device" })).toBeNull()
    expect(view.queryByRole("button", { name: "Use standalone" })).toBeNull()
    expect(view.queryByRole("button", { name: "Switch to this computer" })).toBeNull()
    fireEvent.click(view.getAllByRole("button", { name: "Remove" })[0]!)
    expect(onRemove).not.toHaveBeenCalled()
    const removeDialog = view.getByRole("alertdialog", { name: `Remove ${SAMPLE_DEVICES[0]!.deviceLabel}?` })
    fireEvent.click(removeDialog.querySelector('[data-slot="alert-dialog-action"]')!)
    await waitFor(() => expect(view.queryByRole("alertdialog")).toBeNull())
    expect(onRemove).toHaveBeenCalledWith("k-phone-1")

    fireEvent.click(view.getByRole("button", { name: "How device protection works" }))
    expect(onHelp).toHaveBeenCalledTimes(1)
    fireEvent.click(view.getByRole("button", { name: "Got it" }))

    view.rerender(
      <TrustedDevicesSection
        primaryDevice={{ deviceLabel: "MacBook Pro", current: false }}
        trustedDevices={SAMPLE_DEVICES}
        viewerRole="secondary_desktop"
        onRemoveDevice={onRemove}
        onSwitchToThisComputer={onSwitch}
      />,
    )
    expect(view.queryByRole("button", { name: "Remove" })).toBeNull()
    fireEvent.click(view.getByRole("button", { name: "Make this my main computer" }))
    expect(onSwitch).not.toHaveBeenCalled()
    const switchDialog = view.getByRole("alertdialog", { name: "Make this your main computer?" })
    fireEvent.click(switchDialog.querySelector('[data-slot="alert-dialog-action"]')!)
    await waitFor(() => expect(view.queryByRole("alertdialog")).toBeNull())
    expect(onSwitch).toHaveBeenCalledTimes(1)

    view.rerender(
      <TrustedDevicesSection
        protectionEnabled={false}
        primaryDevice={{ deviceLabel: "MacBook Pro", current: true }}
        trustedDevices={[]}
        viewerRole="main_computer"
        onEnableProtection={onSwitch}
      />,
    )
    expect(view.container.querySelectorAll("hr, [data-slot='separator']").length).toBe(0)
    fireEvent.click(view.getByRole("button", { name: "Turn on device protection" }))
    expect(onSwitch).toHaveBeenCalledTimes(2)

    view.rerender(
      <TrustedDevicesSection
        protectionEnabled={false}
        primaryDevice={{ deviceLabel: "Your main computer", current: false }}
        trustedDevices={[]}
        viewerRole="mobile_or_web"
      />,
    )
    expect(view.queryByRole("button", { name: "Turn on device protection" })).toBeNull()
    expect(view.getByText(/Open Alook Desktop on your main computer/)).toBeDefined()

    view.rerender(
      <TrustedDevicesSection
        primaryDevice={{ deviceLabel: "MacBook Pro", current: false }}
        trustedDevices={[]}
        viewerRole="mobile_or_web"
      />,
    )
    expect(view.queryByRole("button", { name: "Verify this device" })).toBeNull()
    expect(view.queryByRole("button", { name: "Switch to this computer" })).toBeNull()
    view.unmount()
  })

  it(
    "keeps TrustedDevicesSection confirmation open with inline Alert and zero toast on remove/switch failure",
    async () => {
    mocks.toastError.mockClear()
    const onRemove = vi.fn()
      .mockRejectedValueOnce(new Error("Could not remove device"))
      .mockResolvedValueOnce(undefined)
    const onSwitch = vi.fn()
      .mockRejectedValueOnce(new Error("Could not switch main computer"))
      .mockResolvedValueOnce(undefined)

    const view = render(
      <TrustedDevicesSection
        primaryDevice={{ deviceLabel: "MacBook Pro", current: true }}
        trustedDevices={SAMPLE_DEVICES}
        viewerRole="main_computer"
        onRemoveDevice={onRemove}
        onSwitchToThisComputer={onSwitch}
      />,
    )

    fireEvent.click(view.getAllByRole("button", { name: "Remove" })[0]!)
    const removeDialog = view.getByRole("alertdialog", { name: `Remove ${SAMPLE_DEVICES[0]!.deviceLabel}?` })
    fireEvent.click(removeDialog.querySelector('[data-slot="alert-dialog-action"]')!)
    await waitFor(() => expect(view.getByRole("alert")).toHaveTextContent("Could not remove device"))
    expect(mocks.toastError).not.toHaveBeenCalled()
    expect(view.getByRole("alertdialog")).toBeVisible()

    // Retry succeeds and closes the dialog cleanly.
    fireEvent.click(removeDialog.querySelector('[data-slot="alert-dialog-action"]')!)
    await waitFor(() => expect(view.queryByRole("alertdialog")).toBeNull())
    expect(onRemove).toHaveBeenCalledTimes(2)

    view.rerender(
      <TrustedDevicesSection
        primaryDevice={{ deviceLabel: "MacBook Pro", current: false }}
        trustedDevices={SAMPLE_DEVICES}
        viewerRole="secondary_desktop"
        onRemoveDevice={onRemove}
        onSwitchToThisComputer={onSwitch}
      />,
    )
    fireEvent.click(view.getByRole("button", { name: "Make this my main computer" }))
    const switchDialog = view.getByRole("alertdialog", { name: "Make this your main computer?" })
    fireEvent.click(switchDialog.querySelector('[data-slot="alert-dialog-action"]')!)
    await waitFor(() => expect(view.getByRole("alert")).toHaveTextContent("Could not switch main computer"))
    expect(mocks.toastError).not.toHaveBeenCalled()
    fireEvent.click(switchDialog.querySelector('[data-slot="alert-dialog-cancel"]')!)
    await waitFor(() => expect(view.queryByRole("alertdialog")).toBeNull())
    view.unmount()
  })

  it(
    "mounts a fresh DOM element when TrustedDevicesSection transitions across loading, error, and protection-off",
    () => {
    const view = render(
      <TrustedDevicesSection
        loading
        protectionEnabled={false}
        primaryDevice={{ deviceLabel: "Your main computer", current: false }}
        trustedDevices={[]}
        viewerRole="mobile_or_web"
      />,
    )
    const loadingStatus = view.getByRole("status", { name: "Loading trusted devices" })

    view.rerender(
      <TrustedDevicesSection
        loading={false}
        error="Temporary failure"
        protectionEnabled={false}
        primaryDevice={{ deviceLabel: "Your main computer", current: false }}
        trustedDevices={[]}
        viewerRole="mobile_or_web"
      />,
    )
    expect(loadingStatus.isConnected).toBe(false)
    const errorAlert = view.getByRole("alert")
    expect(errorAlert.textContent).toContain("Temporary failure")

    view.rerender(
      <TrustedDevicesSection
        loading={false}
        protectionEnabled={false}
        primaryDevice={{ deviceLabel: "Your main computer", current: false }}
        trustedDevices={[]}
        viewerRole="mobile_or_web"
      />,
    )
    expect(errorAlert.isConnected).toBe(false)
    expect(view.queryByRole("status", { name: "Loading trusted devices" })).toBeNull()
    expect(view.getByText("Device protection is off")).toBeDefined()
    view.unmount()
  })

  it("renders non-dismissible blocking DeviceApprovalRequestDialog across phases with zero close button and footer escape hatches", () => {
    const onAsk = vi.fn()
    const onRetry = vi.fn()
    const onUpdate = vi.fn()
    const onSignOut = vi.fn()
    const onSwitch = vi.fn()

    const view = render(
      <DeviceApprovalRequestDialog
        open
        phase="confirm"
        deviceName="Safari on iPhone"
        mainComputerName="MacBook Pro"
        onRequestApproval={onAsk}
        onSignOut={onSignOut}
      />,
    )
    expect(view.queryByRole("button", { name: "Close" })).toBeNull()
    expect(view.queryByRole("button", { name: "Cancel" })).toBeNull()
    expect(view.queryByRole("button", { name: "Switch to this computer" })).toBeNull()
    fireEvent.keyDown(view.getByTestId("device-verification-blocking-dialog"), { key: "Escape" })
    expect(view.getByTestId("device-verification-blocking-dialog")).toBeDefined()
    fireEvent.click(view.getByRole("button", { name: "Lost your main computer?" }))
    expect(view.getByText("Replace your main computer")).toBeDefined()
    expect(view.getByText(/choose Lost your main computer\? there/)).toBeDefined()
    expect(view.queryByRole("button", { name: "Make this my main computer" })).toBeNull()
    fireEvent.click(view.getByRole("button", { name: "Back" }))
    fireEvent.click(view.getByRole("button", { name: "Ask computer" }))
    expect(onAsk).toHaveBeenCalledTimes(1)
    fireEvent.click(view.getByRole("button", { name: "Sign out" }))
    expect(onSignOut).toHaveBeenCalledTimes(1)

    const onSubmitCode = vi.fn()
    view.rerender(
      <DeviceApprovalRequestDialog
        open
        phase="enter_code"
        deviceName="Mac"
        mainComputerName="MacBook Pro"
        onSubmitCode={onSubmitCode}
        onSwitchToThisComputer={onSwitch}
      />,
    )
    fireEvent.change(view.getByTestId("device-verification-code-input"), { target: { value: "482917" } })
    expect(onSubmitCode).toHaveBeenCalledWith("482917")
    fireEvent.click(view.getByRole("button", { name: "Verify" }))
    expect(onSubmitCode).toHaveBeenCalledTimes(2)

    const onPasteSubmit = vi.fn()
    view.rerender(
      <DeviceApprovalRequestDialog
        open
        phase="enter_code"
        deviceName="Mac"
        mainComputerName="MacBook Pro"
        onSubmitCode={onPasteSubmit}
        onSignOut={onSignOut}
        onSwitchToThisComputer={onSwitch}
      />,
    )
    const pasteInput = view.getByTestId("device-verification-code-input")
    fireEvent.change(pasteInput, { target: { value: "" } })
    fireEvent.paste(pasteInput, { clipboardData: { getData: () => "433 360" } })
    expect(onPasteSubmit).toHaveBeenCalledTimes(1)
    expect(onPasteSubmit).toHaveBeenCalledWith("433360")
    view.rerender(
      <DeviceApprovalRequestDialog
        open
        phase="enter_code"
        deviceName="Mac"
        mainComputerName="MacBook Pro"
        submittingCode
        onSubmitCode={onPasteSubmit}
        onSignOut={onSignOut}
        onSwitchToThisComputer={onSwitch}
      />,
    )
    fireEvent.change(view.getByTestId("device-verification-code-input"), { target: { value: "433360" } })
    fireEvent.click(view.getByRole("button", { name: "Verifying…" }))
    expect(onPasteSubmit).toHaveBeenCalledTimes(1)

    expect(view.queryByRole("button", { name: "Switch to this computer" })).toBeNull()
    fireEvent.click(view.getByRole("button", { name: "Lost your main computer?" }))
    expect(view.getByText("Replace your main computer?")).toBeDefined()
    const replaceDesc = document.querySelector('[data-slot="dialog-description"]')
    expect(replaceDesc?.textContent).toMatch(/Only do this if MacBook Pro is permanently lost or replaced/)
    const replaceHighlight = replaceDesc?.querySelector<HTMLElement>("span.font-medium.text-foreground")
    expect(replaceHighlight?.textContent).toBe("MacBook Pro")
    fireEvent.click(view.getByRole("button", { name: "Back" }))
    expect(view.getByTestId("device-verification-code-input")).toBeDefined()
    const enterCodeHighlight = document.querySelector<HTMLElement>(
      '[data-slot="dialog-description"] span.font-medium.text-foreground',
    )
    expect(enterCodeHighlight?.textContent).toBe("MacBook Pro")
    fireEvent.click(view.getByRole("button", { name: "Lost your main computer?" }))
    fireEvent.click(view.getByRole("button", { name: "Make this my main computer" }))
    expect(onSwitch).toHaveBeenCalledTimes(1)

    view.rerender(
      <DeviceApprovalRequestDialog
        open
        phase="confirm"
        deviceName="Mac"
        mainComputerName="Your main computer"
        onSignOut={onSignOut}
        onSwitchToThisComputer={onSwitch}
      />,
    )
    expect(
      view.getByText(/Only do this if your previous main computer is permanently lost or replaced/),
    ).toBeDefined()
    fireEvent.click(view.getByRole("button", { name: "Back" }))

    view.rerender(
      <DeviceApprovalRequestDialog
        open
        phase="desktop_offline"
        deviceName="Safari on iPhone"
        mainComputerName="MacBook Pro"
        onRetry={onRetry}
        onSignOut={onSignOut}
      />,
    )
    fireEvent.click(view.getByRole("button", { name: "Try again" }))
    expect(onRetry).toHaveBeenCalledTimes(1)

    view.rerender(
      <DeviceApprovalRequestDialog
        open
        phase="upgrade_needed"
        deviceName="Safari on iPhone"
        mainComputerName="MacBook Pro"
        onUpdateApp={onUpdate}
        onSignOut={onSignOut}
      />,
    )
    const upgradeHighlight = document.querySelector<HTMLElement>(
      '[data-slot="dialog-description"] span.font-medium.text-foreground',
    )
    expect(upgradeHighlight?.textContent).toBe("MacBook Pro")
    fireEvent.click(view.getByRole("button", { name: "Update Alook" }))
    expect(onUpdate).toHaveBeenCalledTimes(1)

    // Closing dialog resets internal confirmingReplace and codeValue
    view.rerender(
      <DeviceApprovalRequestDialog
        open={false}
        phase="enter_code"
        deviceName="Chrome on Mac"
        mainComputerName="Main Mac"
      />,
    )
    view.unmount()

    const onCancel = vi.fn()
    const promptView = render(<DesktopApprovalPrompt open deviceLabel="iPhone" code="123456" onCancel={onCancel} />)
    expect(document.body.textContent).toContain("123")
    expect(document.body.textContent).toContain("456")
    fireEvent.click(promptView.getByRole("button", { name: "Cancel" }))
    expect(onCancel).toHaveBeenCalledTimes(1)
    promptView.unmount()

    const helpClose = vi.fn()
    const helpView = render(<DeviceProtectionHelpDialog open onOpenChange={helpClose} />)
    fireEvent.click(helpView.getByRole("button", { name: "Got it" }))
    expect(helpClose).toHaveBeenCalledWith(false)
    helpView.unmount()
  })

  it("resolves single-primary role via signed inventory and runs remove/switch/enable/CRL actions", async () => {
    const mac1 = primaryKey.makeDesktopState([], 1)
    const mac2 = otherKey.makeDesktopState([], 0)
    const { ownerAuth: signedInv, desktopState, server } = await primaryKey.makeSignedInventory("Mac #1", 1)

    expect(await resolveDesktopViewerRole(mac2, server.inventory)).toBe("secondary_desktop")
    expect(await resolveDesktopViewerRole(mac1, server.inventory)).toBe("main_computer")
    expect(await resolveDesktopViewerRole(mac2, {
      rootKeyId: primaryKey.keyId, rootPubKey: primaryKey.pubKey,
      primaryDeviceLabel: "Fake", revocationRev: 1, trustedDevices: [],
    })).toBe("main_computer")

    const { ownerAuth: attackerInv } = await otherKey.makeSignedInventory("Attacker Mac", 0)
    expect(await resolveDesktopViewerRole({ ...mac1, isPrimary: true }, {
      rootKeyId: otherKey.keyId, rootPubKey: otherKey.pubKey,
      primaryDeviceLabel: "Attacker Mac", revocationRev: 0, trustedDevices: [], ownerAuth: attackerInv,
    })).toBe("main_computer")

    // fetchOwnerSecurityServer failure, syncDesktopInventorySnapshot failure, refreshDesktopPrimaryAndCrl branches
    const qcUtil = new QueryClient({ defaultOptions: { queries: { retry: false } } })
    mocks.apiFetch.mockRejectedValueOnce(new Error("net err"))
    expect(await fetchOwnerSecurityServer(qcUtil, "u-1")).toBeUndefined()
    expect(getCachedOwnerSecurityServer(qcUtil, "u-1")).toBeUndefined()

    mocks.desktopAvailable = true
    mocks.getDesktopOwnerState.mockRejectedValueOnce(new Error("keychain locked"))
    expect(await syncDesktopInventorySnapshot("My Mac")).toBeNull()

    mocks.apiFetch.mockResolvedValue(server)
    const onSecondary = vi.fn()
    mocks.getDesktopOwnerState.mockRejectedValueOnce(new Error("state err"))
    expect(await refreshDesktopPrimaryAndCrl(
      qcUtil, () => true, onSecondary, syncDesktopInventorySnapshot, "u-1", { forceFresh: true },
    )).toBeNull()

    mocks.getDesktopOwnerState.mockResolvedValueOnce({ ...desktopState, isPrimary: false, rootKeyId: "Z".repeat(22) })
    mocks.getStoredDeviceAuth.mockResolvedValueOnce({
      ownerUserId: "u-1", deviceKeyId: "D".repeat(22), ownerRootPubKey: "X".repeat(43),
      cert: { issuerKeyId: "Z".repeat(22), expiresAt: Date.now() + 1000, maxLifetimeExp: Date.now() + 1000 },
    })
    expect(await refreshDesktopPrimaryAndCrl(
      qcUtil, () => true, onSecondary, syncDesktopInventorySnapshot, "u-1",
    )).toBeNull()
    expect(mocks.clearStoredDeviceCert).toHaveBeenCalled()

    mocks.getDesktopOwnerState.mockResolvedValueOnce({ ...desktopState, revocationRev: 5 })
    mocks.apiFetch.mockImplementationOnce(async (_url: string, init?: { method?: string }) => {
      if (init?.method === "PUT") throw new Error("put 500")
      return server
    })
    expect(await refreshDesktopPrimaryAndCrl(
      qcUtil, () => true, onSecondary, syncDesktopInventorySnapshot, "u-1",
    )).toBeNull()

    mocks.getDesktopOwnerState.mockResolvedValueOnce(desktopState)
    expect(await refreshDesktopPrimaryAndCrl(
      qcUtil, () => true, onSecondary, syncDesktopInventorySnapshot, "u-1",
    )).toBe(server.revocationList.issuedAt)

    // Secondary desktop -> Switch to this computer
    mocks.apiFetch.mockClear()
    mocks.isTauri = true
    mocks.isDesktop = true
    mocks.desktopAvailable = true
    mocks.getDesktopOwnerState.mockResolvedValue({ ...mac2, signedInventory: attackerInv })
    mocks.apiFetch.mockResolvedValue({ ...server, machines: [] })
    mocks.prepareDesktopPrimarySetup.mockResolvedValueOnce({
      status: "ready", keyId: otherKey.keyId, state: { ...mac2, signedInventory: attackerInv },
    })
    mocks.commitPrimaryOnDesktop.mockResolvedValueOnce({ status: "rebound", keyId: otherKey.keyId })

    let latest!: ReturnType<typeof useOwnerSecurityInventory>
    let lastHookError: Error | null = null
    function Probe({ enabled = true, viewerId }: { enabled?: boolean; viewerId?: string }) {
      latest = useOwnerSecurityInventory({ enabled, ...(viewerId ? { viewerId } : {}) })
      return (
        <div>
          <button type="button" onClick={latest.onRetry}>retry</button>
          <button
            type="button"
            onClick={() => {
              void latest.onRemoveDevice("D".repeat(22)).catch((err: unknown) => {
                lastHookError = err instanceof Error ? err : new Error(String(err))
              })
            }}
          >
            remove
          </button>
          {latest.onEnableProtection && <button type="button" onClick={latest.onEnableProtection}>enable</button>}
          {latest.onSwitchToThisComputer && (
            <button
              type="button"
              onClick={() => {
                void latest.onSwitchToThisComputer().catch((err: unknown) => {
                  lastHookError = err instanceof Error ? err : new Error(String(err))
                })
              }}
            >
              switch
            </button>
          )}
        </div>
      )
    }

    const { qc, view } = renderWithQc(<Probe viewerId="u-1" />)
    await waitFor(() => expect(latest.viewerRole).toBe("secondary_desktop"))
    await act(async () => { latest.onSwitchToThisComputer() })
    await waitFor(() => expect(mocks.toastSuccess).toHaveBeenCalledWith("This computer is now your main computer"))
    expect(mocks.commitPrimaryOnDesktop).toHaveBeenCalledTimes(1)
    const replacePut = mocks.apiFetch.mock.calls.find(
      (c) => c[0] === "/api/community/owner-security/inventory" && c[1]?.method === "PUT",
    )
    expect(replacePut).toBeDefined()
    expect(JSON.parse(replacePut![1].body).replaceRoot).toBe(true)
    view.unmount()
    await qc.cancelQueries()
    qc.clear()

    // syncDesktopInventorySnapshot PUT
    mocks.getDesktopOwnerState.mockResolvedValueOnce({ ...mac1, signedInventory: signedInv })
    mocks.apiFetch.mockResolvedValueOnce({ ok: true })
    expect(await syncDesktopInventorySnapshot("Mac #1")).toBe(mac1.revocationList.issuedAt)

    // Web viewer proof verification + stale minRevocationRev rollback error
    const devA = {
      deviceKeyId: "D".repeat(22),
      devicePubKey: "E".repeat(43),
      deviceLabel: "iPhone",
      allowedScopes: OWNER_ALL_DELEGATABLE_SCOPES,
      issuedAt: Date.now() - 1000,
      approvedAt: Date.now() - 1000,
      enrolledAt: Date.now() - 1000,
      maxLifetimeExp: Date.now() + 86_400_000 * 60,
      expiresAt: Date.now() + 86_400_000 * 10,
      lastRenewedAt: Date.now() - 1000,
      lastActiveAt: Date.now() - 5000,
    }
    const devBotOnly = {
      ...devA, deviceKeyId: "F".repeat(22), deviceLabel: "VPS Bot",
      allowedScopes: ["bot:message"] as ["bot:message"], lastActiveAt: 0,
    }
    const devRestricted = {
      ...devA, deviceKeyId: "G".repeat(22), deviceLabel: "Legacy Phone",
      allowedScopes: ["pii:manage"] as ["pii:manage"], lastActiveAt: 0,
    }
    const signed2 = await primaryKey.makeSignedInventory("Main Mac", 2, [devA, devBotOnly, devRestricted])
    mocks.isTauri = false
    mocks.isDesktop = false
    mocks.desktopAvailable = false
    mocks.apiFetch.mockImplementation(async (_url: string, init?: { method?: string }) =>
      init?.method === "PUT" ? { ok: true } : signed2.server,
    )
    mocks.getStoredDeviceAuth.mockResolvedValue({
      ownerUserId: "u-1", deviceKeyId: devA.deviceKeyId, ownerRootPubKey: primaryKey.pubKey, minRevocationRev: 1,
      cert: {
        ownerUserId: "u-1", issuerKeyId: signed2.desktopState.rootKeyId,
        expiresAt: Date.now() + 86_400_000, maxLifetimeExp: Date.now() + 86_400_000 * 30,
      },
    })
    const { view: webProofView } = renderWithQc(<Probe />)
    await waitFor(() => expect(latest.trustedDevices).toHaveLength(3))
    expect(latest.trustedDevices[0]!.current).toBe(true)
    expect(latest.trustedDevices[1]!.needsUpdate).toBe(false)
    expect(latest.trustedDevices[2]!.needsUpdate).toBe(true)
    lastHookError = null
    mocks.toastError.mockClear()
    fireEvent.click(webProofView.getByText("remove"))
    await waitFor(() => expect(lastHookError?.message).toContain("Open Alook on your main computer"))
    expect(mocks.toastError).not.toHaveBeenCalled()
    fireEvent.click(webProofView.getByText("retry"))
    webProofView.unmount()

    mocks.getStoredDeviceAuth.mockResolvedValue({
      ownerUserId: "u-1", deviceKeyId: devA.deviceKeyId, ownerRootPubKey: primaryKey.pubKey, minRevocationRev: 99,
      cert: {
        ownerUserId: "u-1", issuerKeyId: signed2.desktopState.rootKeyId,
        expiresAt: Date.now() + 86_400_000, maxLifetimeExp: Date.now() + 86_400_000 * 30,
      },
    })
    const { view: rollbackView } = renderWithQc(<Probe />)
    await waitFor(() => expect(latest.error).toBeTruthy())
    rollbackView.unmount()

    // TrustedDevicesTab emits ownerAuthRequired on expired cert and CRL-revoked cert
    mocks.emitOwnerAuthRequired.mockClear()
    mocks.clearStoredDeviceCert.mockClear()
    mocks.getStoredDeviceAuth.mockResolvedValueOnce({
      ownerUserId: "u-1", ownerRootPubKey: primaryKey.pubKey, deviceKeyId: "k-expired", minRevocationRev: 0,
      cert: { ownerUserId: "u-1", expiresAt: Date.now() - 1_000, maxLifetimeExp: Date.now() + 86_400_000 },
    })
    mocks.apiFetch.mockResolvedValueOnce(server)
    const { view: tabView } = renderWithQc(<TrustedDevicesTab enabled />)
    await waitFor(() => expect(mocks.emitOwnerAuthRequired).toHaveBeenCalledTimes(1))
    expect(mocks.clearStoredDeviceCert).toHaveBeenCalledWith("u-1")
    tabView.unmount()

    mocks.emitOwnerAuthRequired.mockClear()
    mocks.clearStoredDeviceCert.mockClear()
    const signedCrlWithRevoked = await primaryKey.signCrl(2, ["k-revoked-device"])
    mocks.getStoredDeviceAuth.mockResolvedValueOnce({
      ownerUserId: "u-1", ownerRootPubKey: primaryKey.pubKey, deviceKeyId: "k-revoked-device", minRevocationRev: 1,
      cert: { ownerUserId: "u-1", expiresAt: Date.now() + 86_400_000, maxLifetimeExp: Date.now() + 30 * 86_400_000 },
    })
    mocks.apiFetch.mockResolvedValueOnce({
      inventory: { ...server.inventory, revocationRev: 2 },
      revocationList: signedCrlWithRevoked,
    })
    const { view: revView } = renderWithQc(<TrustedDevicesTab enabled />)
    await waitFor(() => expect(mocks.clearStoredDeviceCert).toHaveBeenCalledWith("u-1"))
    expect(mocks.emitOwnerAuthRequired).toHaveBeenCalledTimes(1)
    revView.unmount()

    // Main computer enableProtection (ok_sync_pending, unavailable) & 4 revokeDeviceOnDesktop outcomes
    vi.clearAllMocks()
    mocks.isTauri = true
    mocks.isDesktop = true
    mocks.desktopAvailable = true
    mocks.getDesktopOwnerState.mockResolvedValue(signed2.desktopState)
    mocks.getStoredDeviceAuth.mockResolvedValue(null)
    mocks.apiFetch.mockImplementation(async (_url: string, init?: { method?: string }) =>
      init?.method === "PUT" ? { ok: true } : signed2.server,
    )
    const { qc: qcMain, view: mainView } = renderWithQc(<Probe />)
    await waitFor(() => expect(latest.viewerRole).toBe("main_computer"))

    mocks.prepareDesktopPrimarySetup.mockResolvedValueOnce({ status: "ready", state: signed2.desktopState })
    mocks.commitPrimaryOnDesktop.mockResolvedValueOnce({ status: "bootstrapped", daemonSynced: false })
    fireEvent.click(mainView.getByText("enable"))
    await waitFor(() => expect(mocks.toastWarning).toHaveBeenCalledTimes(1))

    mocks.prepareDesktopPrimarySetup.mockResolvedValueOnce(null)
    fireEvent.click(mainView.getByText("enable"))
    await waitFor(() => expect(mocks.toastError).toHaveBeenCalledTimes(1))

    const revokeCases: Array<{
      res: unknown
      failPut?: boolean
      assert: () => void
    }> = [
      { res: { status: "cancelled" }, assert: () => expect(mocks.revokeDeviceOnDesktop).toHaveBeenCalledTimes(1) },
      { res: { status: "revoked" }, assert: () => expect(mocks.toastSuccess).toHaveBeenCalledTimes(1) },
      { res: { status: "revoked" }, failPut: true, assert: () => expect(mocks.toastWarning).toHaveBeenCalledTimes(2) },
      {
        res: null,
        assert: () => {
          expect(lastHookError?.message).toBeTruthy()
          expect(mocks.toastError).toHaveBeenCalledTimes(1)
        },
      },
    ]
    for (const c of revokeCases) {
      lastHookError = null
      mocks.revokeDeviceOnDesktop.mockResolvedValueOnce(c.res)
      if (c.failPut) {
        mocks.apiFetch.mockImplementationOnce(async (_url: string, init?: { method?: string }) => {
          if (init?.method === "PUT") throw new Error("sync 500")
          return signed2.server
        })
      }
      fireEvent.click(mainView.getByText("remove"))
      await waitFor(c.assert)
    }

    mainView.rerender(<QueryClientProvider client={qcMain}><Probe enabled={false} /></QueryClientProvider>)
    expect(latest.error).toBeNull()
    mainView.unmount()

    // Desktop state & stored device fetch rejection fallbacks + secondary desktop switch sync_pending & error
    mocks.getDesktopOwnerState.mockRejectedValueOnce(new Error("state boom"))
    mocks.getStoredDeviceAuth.mockRejectedValueOnce(new Error("idb boom"))
    const { view: errView } = renderWithQc(<Probe />)
    await waitFor(() => expect(latest.viewerRole).toBe("secondary_desktop"))
    mocks.prepareDesktopPrimarySetup.mockResolvedValueOnce({ status: "ready", state: signed2.desktopState })
    mocks.commitPrimaryOnDesktop.mockResolvedValueOnce({ status: "rebound", daemonSynced: false })
    fireEvent.click(errView.getByText("switch"))
    await waitFor(() => expect(mocks.toastWarning).toHaveBeenCalledTimes(3))
    lastHookError = null
    mocks.prepareDesktopPrimarySetup.mockRejectedValueOnce(new Error("switch boom"))
    fireEvent.click(errView.getByText("switch"))
    await waitFor(() => expect(lastHookError?.message).toBeTruthy())
    expect(mocks.toastError).toHaveBeenCalledTimes(1)
    errView.unmount()

    // Explicit opt-in: unpinned Desktop skips Keychain until Turn on device protection is clicked
    vi.clearAllMocks()
    mocks.isTauri = true
    mocks.isDesktop = true
    mocks.desktopAvailable = true
    mocks.apiFetch.mockResolvedValueOnce({ inventory: { revocationRev: 0, trustedDevices: [] }, revocationList: null })
    const { view: optInView } = renderWithQc(<TrustedDevicesTab enabled />)
    const enableBtn = await optInView.findByRole("button", { name: "Turn on device protection" })
    expect(mocks.getDesktopOwnerState).not.toHaveBeenCalled()
    expect(mocks.emitOwnerAuthRequired).not.toHaveBeenCalled()

    mocks.prepareDesktopPrimarySetup.mockResolvedValueOnce({ status: "cancelled" })
    fireEvent.click(enableBtn)
    await waitFor(() => expect(mocks.prepareDesktopPrimarySetup).toHaveBeenCalledTimes(1))
    expect(mocks.commitPrimaryOnDesktop).not.toHaveBeenCalled()
    expect(mocks.toastSuccess).not.toHaveBeenCalled()

    mocks.prepareDesktopPrimarySetup.mockResolvedValueOnce({
      status: "ready", keyId: primaryKey.keyId, state: { ...mac1, signedInventory: signedInv },
    })
    mocks.commitPrimaryOnDesktop.mockResolvedValueOnce({ status: "bootstrapped", keyId: primaryKey.keyId })
    mocks.apiFetch.mockResolvedValueOnce({ ok: true })
    mocks.apiFetch.mockResolvedValueOnce(server)
    fireEvent.click(enableBtn)
    await waitFor(() => expect(mocks.toastSuccess).toHaveBeenCalledWith("Device protection turned on"))
    expect(mocks.commitPrimaryOnDesktop).toHaveBeenCalledTimes(1)
    optInView.unmount()
  })

  it("highlights live computer names as foreground strong entities and keeps OTP footer single-row safe", () => {
    const waitView = render(
      <DeviceApprovalRequestDialog
        open
        phase="waiting"
        deviceName="Safari on iPhone"
        mainComputerName="MacBook Pro"
        onSignOut={() => {}}
      />,
    )
    const status = waitView.getByRole("status")
    const highlighted = status.querySelector("strong")
    expect(highlighted).not.toBeNull()
    expect(highlighted?.textContent).toBe("MacBook Pro")
    expect(highlighted).toHaveClass("font-medium", "text-foreground")
    waitView.unmount()

    const otpView = render(
      <DeviceApprovalRequestDialog
        open
        phase="enter_code"
        deviceName="Safari on iPhone"
        mainComputerName="MacBook Pro"
        onSignOut={() => {}}
        onSubmitCode={() => {}}
      />,
    )
    const signOutBtn = otpView.getByRole("button", { name: "Sign out" })
    const lostBtn = otpView.getByRole("button", { name: "Lost your main computer?" })
    expect(signOutBtn).toHaveClass("shrink-0", "whitespace-nowrap")
    expect(lostBtn).toHaveClass("min-w-0", "shrink", "whitespace-normal", "text-right")
    const slots = document.querySelectorAll('[data-slot="input-otp-slot"]')
    expect(slots).toHaveLength(6)
    expect(slots[0]).toHaveClass("max-sm:w-[min(2.25rem,32px)]!")
    otpView.unmount()

    const sectionView = render(
      <TrustedDevicesSection
        protectionEnabled
        primaryDevice={{ deviceLabel: "Studio Mac", current: false }}
        trustedDevices={[]}
        viewerRole="mobile_or_web"
      />,
    )
    const highlightedLabel = sectionView.container.querySelector("p span.font-medium.text-foreground")
    expect(highlightedLabel).not.toBeNull()
    expect(highlightedLabel?.textContent).toBe("Studio Mac")
    sectionView.unmount()
  })

  it("wires live RecentSecurityBlocksSection actions inside TrustedDevicesTab", async () => {
    resetOwnerSecurityBlocks()
    syncOwnerSecurityBlocksAccount("u-1")
    mocks.apiFetch.mockResolvedValue({
      inventory: {
        ownerUserId: "u-1",
        rootKeyId: primaryKey.keyId,
        rootPubKey: primaryKey.pubKey,
        revocationRev: 0,
        trustedDevices: [],
      },
      revocationList: null,
    })
    const now = Date.now()
    dispatchIncomingOwnerSecurityBlockFrame({
      type: "community:owner.security_blocks_snapshot",
      items: [
        {
          eventId: "blk_tab_1",
          occurredAt: now - 30_000,
          machineId: "cm_1",
          machineLabel: "MacBook Pro",
          category: "message",
          hint: "device_reapproval",
          count: 1,
          referenceId: "blk_tab001",
          targetLabel: "Chat message · #release-ops",
          channelRef: "/Acme#1024/release-ops",
          messageSeq: 12,
        },
        {
          eventId: "blk_tab_2",
          occurredAt: now - 60_000,
          machineId: "cm_1",
          machineLabel: "MacBook Pro",
          category: "message",
          hint: "unexpected",
          count: 1,
          referenceId: "blk_tab002",
          targetLabel: "Chat message · #release-ops",
          channelRef: "/Acme#1024/release-ops",
          messageSeq: 13,
        },
      ],
    }, now)

    const client = new QueryClient({ defaultOptions: { queries: { retry: false } } })
    const view = render(
      <QueryClientProvider client={client}>
        <TrustedDevicesTab enabled />
      </QueryClientProvider>,
    )

    const viewLogBtns = await view.findAllByRole("button", { name: "View log" })
    fireEvent.click(viewLogBtns[0]!)
    fireEvent.click(view.getByRole("button", { name: "Approve device" }))
    expect(mocks.emitOwnerAuthRequired).toHaveBeenCalledWith({
      kind: "control",
      scope: "security_block_reapproval",
      pathname: "/api/community/owner-security/blocks/clear",
    })

    fireEvent.click(view.getByRole("button", { name: "Clear" }))
    await waitFor(() => {
      expect(view.queryByRole("button", { name: "View log" })).toBeNull()
    })
    view.unmount()

    // P1-1/P1-3: Desktop fails closed while unresolved and hides Approve device on main_computer
    mocks.isTauri = true
    mocks.isDesktop = true
    mocks.desktopAvailable = true
    mocks.getDesktopOwnerState.mockResolvedValue({
      ownerUserId: "u-1",
      rootKeyId: primaryKey.keyId,
      rootPubKey: primaryKey.pubKey,
      revocationRev: 0,
      isPrimary: true,
      trustedDevices: [],
      revocationList: {
        schema: "alook-owner-crl-v1",
        ownerUserId: "u-1",
        issuerKeyId: primaryKey.keyId,
        rev: 0,
        issuedAt: now,
        expiresAt: now + 86_400_000,
        revokedKeyIds: [],
        sig: "sig",
      },
    })
    dispatchIncomingOwnerSecurityBlockFrame({
      type: "community:owner.security_blocks_snapshot",
      items: [
        {
          eventId: "blk_tab_main",
          occurredAt: now + 1_000,
          machineId: "cm_1",
          machineLabel: "MacBook Pro",
          category: "message",
          hint: "device_reapproval",
          count: 1,
          referenceId: "blk_main01",
          targetLabel: "Chat message · #release-ops",
          channelRef: "/Acme#1024/release-ops",
          messageSeq: 19,
        },
      ],
    }, now + 2_000)

    const mainClient = new QueryClient({ defaultOptions: { queries: { retry: false } } })
    const mainView = render(
      <QueryClientProvider client={mainClient}>
        <TrustedDevicesTab enabled />
      </QueryClientProvider>,
    )
    const mainViewLog = await mainView.findByRole("button", { name: "View log" })
    fireEvent.click(mainViewLog)
    expect(mainView.queryByRole("button", { name: "Approve device" })).toBeNull()
    mainView.unmount()
    resetOwnerSecurityBlocks()
  })

  it("#12 resolveVerifiedOwnerRoot enforces zero-trust verification against server forgery", async () => {
    const qc = new QueryClient({ defaultOptions: { queries: { retry: false } } })
    const forgedPub = "F".repeat(43)
    const now = Date.now()

    // 1. Forged server rootPubKey mismatching local primary Desktop -> returns null (never trusts server)
    mocks.isTauri = true
    mocks.isDesktop = true
    mocks.desktopAvailable = true
    mocks.apiFetch.mockResolvedValueOnce({
      inventory: { rootKeyId: primaryKey.keyId, rootPubKey: forgedPub, revocationRev: 0, trustedDevices: [] },
      revocationList: null,
    })
    mocks.getDesktopOwnerState.mockResolvedValueOnce({
      ownerUserId: "u-1", rootKeyId: primaryKey.keyId, rootPubKey: primaryKey.pubKey, isPrimary: true,
      revocationRev: 0, trustedDevices: [],
    })
    mocks.getStoredDeviceAuth.mockResolvedValueOnce(null)
    expect(await resolveVerifiedOwnerRoot(qc, "u-1")).toBeNull()

    // 2. Main Computer Desktop matching server root -> returns verified root
    qc.clear()
    mocks.apiFetch.mockResolvedValueOnce({
      inventory: { rootKeyId: primaryKey.keyId, rootPubKey: primaryKey.pubKey, revocationRev: 0, trustedDevices: [] },
      revocationList: null,
    })
    mocks.getDesktopOwnerState.mockResolvedValueOnce({
      ownerUserId: "u-1", rootKeyId: primaryKey.keyId, rootPubKey: primaryKey.pubKey, isPrimary: true,
      revocationRev: 0, trustedDevices: [],
    })
    mocks.getStoredDeviceAuth.mockResolvedValueOnce(null)
    expect(await resolveVerifiedOwnerRoot(qc, "u-1")).toEqual({
      rootKeyId: primaryKey.keyId,
      rootPubKey: primaryKey.pubKey,
    })

    // 3. Paired Web/Mobile device cert matching server root -> returns verified root via useVerifiedOwnerRoot
    qc.clear()
    mocks.isTauri = false
    mocks.isDesktop = false
    mocks.desktopAvailable = false
    setAccountProtectionEnabled("u-1", true)
    mocks.apiFetch.mockResolvedValueOnce({
      inventory: { rootKeyId: primaryKey.keyId, rootPubKey: primaryKey.pubKey, revocationRev: 0, trustedDevices: [] },
      revocationList: null,
    })
    mocks.getStoredDeviceAuth.mockResolvedValueOnce({
      ownerUserId: "u-1",
      deviceKeyId: "D".repeat(22),
      ownerRootPubKey: primaryKey.pubKey,
      cert: {
        v: 1, ownerUserId: "u-1", deviceKeyId: "D".repeat(22), devicePubKey: "P".repeat(43),
        deviceLabel: "Chrome", allowedScopes: OWNER_ALL_DELEGATABLE_SCOPES,
        issuedAt: now - 1000, expiresAt: now + 86_400_000, enrolledAt: now - 1000,
        maxLifetimeExp: now + 10 * 86_400_000, issuerKeyId: primaryKey.keyId, issuerSig: "S".repeat(86),
      },
    })
    function ProbeRoot() {
      const root = useVerifiedOwnerRoot("u-1", true)
      return <div data-testid="verified-root">{root?.rootKeyId ?? "none"}</div>
    }
    const probeView = render(
      <QueryClientProvider client={qc}><ProbeRoot /></QueryClientProvider>,
    )
    await waitFor(() => expect(probeView.getByTestId("verified-root").textContent).toBe(primaryKey.keyId))
    // Disabling protection immediately returns null instead of stale cached root
    act(() => { setAccountProtectionEnabled("u-1", false) })
    await waitFor(() => expect(probeView.getByTestId("verified-root").textContent).toBe("none"))
    probeView.unmount()

    // 4. Empty server inventory -> returns null cleanly
    qc.clear()
    mocks.apiFetch.mockResolvedValueOnce({
      inventory: { rootKeyId: null, revocationRev: 0, trustedDevices: [] },
      revocationList: null,
    })
    expect(await resolveVerifiedOwnerRoot(qc, "u-1")).toBeNull()

    // 5. P0-1: cross-account Desktop Keychain root (ownerUserId !== viewerId) -> rejected (null)
    qc.clear()
    mocks.isTauri = true
    mocks.isDesktop = true
    mocks.desktopAvailable = true
    mocks.apiFetch.mockResolvedValueOnce({
      inventory: { rootKeyId: primaryKey.keyId, rootPubKey: primaryKey.pubKey, revocationRev: 0, trustedDevices: [] },
      revocationList: null,
    })
    mocks.getDesktopOwnerState.mockResolvedValueOnce({
      ownerUserId: "u-acct-A", rootKeyId: primaryKey.keyId, rootPubKey: primaryKey.pubKey, isPrimary: true,
      revocationRev: 0, trustedDevices: [],
    })
    mocks.getStoredDeviceAuth.mockResolvedValueOnce(null)
    expect(await resolveVerifiedOwnerRoot(qc, "u-acct-B")).toBeNull()

    // 6. P0-1: wrong ownerUserId or expired IDB cert -> rejected (null)
    qc.clear()
    mocks.isTauri = false
    mocks.isDesktop = false
    mocks.desktopAvailable = false
    mocks.apiFetch.mockResolvedValue({
      inventory: { rootKeyId: primaryKey.keyId, rootPubKey: primaryKey.pubKey, revocationRev: 0, trustedDevices: [] },
      revocationList: null,
    })
    mocks.getStoredDeviceAuth.mockResolvedValueOnce({
      ownerUserId: "u-acct-A",
      deviceKeyId: "D".repeat(22),
      ownerRootPubKey: primaryKey.pubKey,
      cert: {
        v: 1, ownerUserId: "u-acct-A", deviceKeyId: "D".repeat(22), devicePubKey: "P".repeat(43),
        deviceLabel: "Chrome", allowedScopes: OWNER_ALL_DELEGATABLE_SCOPES,
        issuedAt: now - 1000, expiresAt: now + 86_400_000, enrolledAt: now - 1000,
        maxLifetimeExp: now + 10 * 86_400_000, issuerKeyId: primaryKey.keyId, issuerSig: "S".repeat(86),
      },
    })
    expect(await resolveVerifiedOwnerRoot(qc, "u-acct-B")).toBeNull()

    qc.clear()
    mocks.getStoredDeviceAuth.mockResolvedValueOnce({
      ownerUserId: "u-1",
      deviceKeyId: "D".repeat(22),
      ownerRootPubKey: primaryKey.pubKey,
      cert: {
        v: 1, ownerUserId: "u-1", deviceKeyId: "D".repeat(22), devicePubKey: "P".repeat(43),
        deviceLabel: "Chrome", allowedScopes: OWNER_ALL_DELEGATABLE_SCOPES,
        issuedAt: now - 86_400_000, expiresAt: now - 10_000, enrolledAt: now - 86_400_000,
        maxLifetimeExp: now + 10 * 86_400_000, issuerKeyId: primaryKey.keyId, issuerSig: "S".repeat(86),
      },
    })
    expect(await resolveVerifiedOwnerRoot(qc, "u-1")).toBeNull()

    // 7. P0-1: empty viewerId with no active owner fails closed without touching /inventory or IDB
    resetOwnerStubForTest()
    mocks.apiFetch.mockClear()
    expect(await resolveVerifiedOwnerRoot(qc, "")).toBeNull()
    expect(mocks.apiFetch).not.toHaveBeenCalled()
  })
})
