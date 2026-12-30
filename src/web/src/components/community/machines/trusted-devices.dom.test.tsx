import React from "react"
import { beforeAll, beforeEach, describe, expect, it, vi } from "vitest"
import { QueryClient, QueryClientProvider } from "@tanstack/react-query"
import {
  OWNER_AUTH_CTRL_DOMAIN,
  OWNER_AUTH_REVOKE_DOMAIN,
  OWNER_REVOCATION_MAX_TTL_MS,
  buildOwnerSigningInput,
  bytesToBase64Url,
  computeOwnerKeyId,
  computeOwnerPayloadHash,
  type OwnerAuthEnvelope,
  type OwnerRevocationList,
} from "@alook/shared/owner-auth"
import { act, fireEvent, render, waitFor } from "@/test/react-dom-harness"
import type { DesktopOwnerStateSnapshot } from "@/lib/owner-auth/owner-signer"
import {
  detectDeviceLabel,
  inferTrustedDeviceKind,
  resolveDesktopViewerRole,
  syncDesktopInventorySnapshot,
  useOwnerSecurityInventory,
  type TrustedDeviceItem,
} from "@/hooks/community/use-owner-security-inventory"
import {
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
  prepareEnableProtectionOnDesktop: vi.fn(),
  prepareRebindPrimaryOnDesktop: vi.fn(),
  commitPrimaryOnDesktop: vi.fn(),
  getStoredDeviceAuth: vi.fn(),
  clearStoredDeviceCert: vi.fn(async () => undefined),
  profileViewerId: "u-1" as string | null,
}))

vi.mock("sonner", () => ({
  toast: {
    success: mocks.toastSuccess,
    warning: mocks.toastWarning,
    error: mocks.toastError,
  },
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

vi.mock("@/lib/owner-auth/owner-signer", () => ({
  isDesktopOwnerAuthAvailable: () => mocks.desktopAvailable,
  getDesktopOwnerState: mocks.getDesktopOwnerState,
  revokeDeviceOnDesktop: mocks.revokeDeviceOnDesktop,
  prepareEnableProtectionOnDesktop: mocks.prepareEnableProtectionOnDesktop,
  prepareRebindPrimaryOnDesktop: mocks.prepareRebindPrimaryOnDesktop,
  commitPrimaryOnDesktop: mocks.commitPrimaryOnDesktop,
  bootstrapLocalDaemonOwnerTrust: vi.fn(async () => ({ status: "bootstrapped" })),
  resolveCurrentOwnerHandle: vi.fn(() => "@gus#1813"),
}))

vi.mock("@/lib/owner-auth/device-auth", () => ({
  getStoredDeviceAuth: mocks.getStoredDeviceAuth,
  clearStoredDeviceCert: mocks.clearStoredDeviceCert,
}))

vi.mock("@/stores/community/ws", () => ({
  useCommunityWsStore: (selector: (s: { profileViewerId: string | null }) => unknown) =>
    selector({ profileViewerId: mocks.profileViewerId }),
}))

type KeyFixture = {
  pubKey: string
  keyId: string
  signCtrl: (payload: Record<string, unknown>, scope: "owner:inventory", minRev?: number) => Promise<OwnerAuthEnvelope>
  signCrl: (rev: number, revokedKeyIds: string[]) => Promise<OwnerRevocationList>
}

async function createKeyFixture(ownerUserId: string): Promise<KeyFixture> {
  const kp = (await crypto.subtle.generateKey("Ed25519", true, ["sign", "verify"])) as CryptoKeyPair
  const rawPub = new Uint8Array(await crypto.subtle.exportKey("raw", kp.publicKey))
  const pubKey = bytesToBase64Url(rawPub)
  const keyId = await computeOwnerKeyId(rawPub)
  return {
    pubKey,
    keyId,
    async signCtrl(payload, scope, minRevocationRev) {
      const iat = Date.now()
      const exp = iat + 60_000
      const nonce = "nonce_inventory_test_1234"
      const payloadHash = await computeOwnerPayloadHash(payload)
      const signingInput = buildOwnerSigningInput(OWNER_AUTH_CTRL_DOMAIN, {
        v: 1, keyId, ownerUserId, scope, nonce, iat, exp, payloadHash, minRevocationRev,
      })
      const sigBytes = new Uint8Array(
        await crypto.subtle.sign("Ed25519", kp.privateKey, new TextEncoder().encode(signingInput)),
      )
      return {
        v: 1, alg: "ed25519", keyId, pubKey, ownerUserId, scope, nonce, iat, exp, payloadHash,
        sig: bytesToBase64Url(sigBytes),
        ...(minRevocationRev !== undefined ? { minRevocationRev } : {}),
      }
    },
    async signCrl(rev, revokedKeyIds) {
      const issuedAt = Date.now()
      const base = {
        v: 1 as const,
        ownerUserId,
        rev,
        revokedKeyIds,
        issuedAt,
        expiresAt: issuedAt + OWNER_REVOCATION_MAX_TTL_MS,
        issuerKeyId: keyId,
      }
      const sigBytes = new Uint8Array(
        await crypto.subtle.sign(
          "Ed25519", kp.privateKey, new TextEncoder().encode(buildOwnerSigningInput(OWNER_AUTH_REVOKE_DOMAIN, base)),
        ),
      )
      return { ...base, issuerSig: bytesToBase64Url(sigBytes) }
    },
  }
}

let primaryKey: KeyFixture
let otherKey: KeyFixture

beforeAll(async () => {
  primaryKey = await createKeyFixture("u-1")
  otherKey = await createKeyFixture("u-1")
})

function makeDesktopState(
  key: KeyFixture,
  devices: DesktopOwnerStateSnapshot["trustedDevices"] = [],
  rev = 1,
): DesktopOwnerStateSnapshot {
  const now = Date.now()
  return {
    ownerUserId: "u-1",
    rootKeyId: key.keyId,
    rootPubKey: key.pubKey,
    revocationRev: rev,
    trustedDevices: devices,
    revocationList: {
      v: 1,
      ownerUserId: "u-1",
      rev,
      revokedKeyIds: [],
      issuedAt: now,
      expiresAt: now + OWNER_REVOCATION_MAX_TTL_MS,
      issuerKeyId: key.keyId,
      issuerSig: "A".repeat(86),
    },
  }
}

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

describe("Trusted Devices UI, blocking modal, and single-primary inventory hook", () => {
  beforeEach(() => {
    vi.clearAllMocks()
    mocks.isTauri = false
    mocks.isDesktop = false
    mocks.desktopAvailable = false
    mocks.profileViewerId = "u-1"
    mocks.getStoredDeviceAuth.mockResolvedValue(null)
  })

  it("formats match codes, infers device kinds, and detects labels", () => {
    expect(formatMatchCode("482917")).toBe("482 917")
    expect(formatMatchCode("482-917")).toBe("482 917")
    expect(formatMatchCode("pending")).toBe("pending")
    expect(inferTrustedDeviceKind("Safari on iPhone")).toBe("phone")
    expect(inferTrustedDeviceKind("MacBook Pro")).toBe("computer")
    expect(inferTrustedDeviceKind("Chrome on Mac")).toBe("browser")
    expect(detectDeviceLabel(true).length).toBeGreaterThan(0)
    expect(detectDeviceLabel(false).length).toBeGreaterThan(0)
  })

  it("renders TrustedDevicesSection with zero dividers, no inline verify card, and Make this my main computer on secondary desktop", () => {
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
    // Phone/Web: Lost your main computer? opens read-only guidance with Back only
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
        onSignOut={onSignOut}
        onSwitchToThisComputer={onSwitch}
      />,
    )
    fireEvent.change(view.getByTestId("device-verification-code-input"), { target: { value: "482917" } })
    expect(onSubmitCode).toHaveBeenCalledWith("482917")

    // V16 Track A P2-1: pasting space-formatted "433 360" strips spaces and submits once; submittingCode blocks dupes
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
    expect(view.getByText(/Only do this if MacBook Pro is permanently lost or replaced/)).toBeDefined()
    fireEvent.click(view.getByRole("button", { name: "Back" }))
    expect(view.getByTestId("device-verification-code-input")).toBeDefined()
    fireEvent.click(view.getByRole("button", { name: "Lost your main computer?" }))
    fireEvent.click(view.getByRole("button", { name: "Make this my main computer" }))
    expect(onSwitch).toHaveBeenCalledTimes(1)

    // Generic fallback copy when mainComputerName is unknown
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
    fireEvent.click(view.getByRole("button", { name: "Update Alook" }))
    expect(onUpdate).toHaveBeenCalledTimes(1)
    view.unmount()

    const helpClose = vi.fn()
    const helpView = render(<DeviceProtectionHelpDialog open onOpenChange={helpClose} />)
    fireEvent.click(helpView.getByRole("button", { name: "Got it" }))
    expect(helpClose).toHaveBeenCalledWith(false)
    helpView.unmount()
  })

  it("resolves single-primary desktop role strictly via signed inventory proof and runs remove/switch actions", async () => {
    const mac1 = makeDesktopState(primaryKey, [], 1)
    const mac2 = makeDesktopState(otherKey, [], 0)
    const signedInv = await primaryKey.signCtrl({
      type: "owner:inventory",
      ownerUserId: "u-1",
      primaryDeviceLabel: "Mac #1",
      trustedDevices: [],
    }, "owner:inventory", 1)

    expect(await resolveDesktopViewerRole(mac2, {
      rootKeyId: primaryKey.keyId,
      rootPubKey: primaryKey.pubKey,
      primaryDeviceLabel: "Mac #1",
      revocationRev: 1,
      trustedDevices: [],
      ownerAuth: signedInv,
    })).toBe("secondary_desktop")

    expect(await resolveDesktopViewerRole(mac1, {
      rootKeyId: primaryKey.keyId,
      rootPubKey: primaryKey.pubKey,
      primaryDeviceLabel: "Mac #1",
      revocationRev: 1,
      trustedDevices: [],
      ownerAuth: signedInv,
    })).toBe("main_computer")

    // Unsigned / forged inventory cannot demote desktop
    expect(await resolveDesktopViewerRole(mac2, {
      rootKeyId: primaryKey.keyId,
      rootPubKey: primaryKey.pubKey,
      primaryDeviceLabel: "Fake",
      revocationRev: 1,
      trustedDevices: [],
    })).toBe("main_computer")

    // P0-RT1: established Primary Desktop (isPrimary: true) cannot be demoted by an
    // attacker-supplied self-signed owner:inventory with a different rootKeyId
    const attackerInv = await otherKey.signCtrl({
      type: "owner:inventory",
      ownerUserId: "u-1",
      primaryDeviceLabel: "Attacker Mac",
      trustedDevices: [],
    }, "owner:inventory", 0)
    expect(await resolveDesktopViewerRole({ ...mac1, isPrimary: true }, {
      rootKeyId: otherKey.keyId,
      rootPubKey: otherKey.pubKey,
      primaryDeviceLabel: "Attacker Mac",
      revocationRev: 0,
      trustedDevices: [],
      ownerAuth: attackerInv,
    })).toBe("main_computer")

    // Test useOwnerSecurityInventory hook on secondary desktop -> Switch to this computer
    mocks.isTauri = true
    mocks.isDesktop = true
    mocks.desktopAvailable = true
    mocks.getDesktopOwnerState.mockResolvedValue({ ...mac2, signedInventory: attackerInv })
    mocks.apiFetch.mockResolvedValue({
      inventory: {
        rootKeyId: primaryKey.keyId,
        rootPubKey: primaryKey.pubKey,
        primaryDeviceLabel: "Mac #1",
        revocationRev: 1,
        trustedDevices: [],
        ownerAuth: signedInv,
      },
      revocationList: mac1.revocationList,
      machines: [],
    })
    mocks.prepareRebindPrimaryOnDesktop.mockResolvedValueOnce({
      status: "ready",
      keyId: otherKey.keyId,
      state: { ...mac2, signedInventory: attackerInv },
    })
    mocks.commitPrimaryOnDesktop.mockResolvedValueOnce({ status: "rebound", keyId: otherKey.keyId })

    const qc = new QueryClient({ defaultOptions: { queries: { retry: false } } })
    let hookResult!: ReturnType<typeof useOwnerSecurityInventory>
    function Harness() {
      hookResult = useOwnerSecurityInventory({ enabled: true, viewerId: "u-1" })
      return null
    }
    const view = render(
      <QueryClientProvider client={qc}>
        <Harness />
      </QueryClientProvider>,
    )
    await waitFor(() => expect(hookResult.viewerRole).toBe("secondary_desktop"))
    await act(async () => { hookResult.onSwitchToThisComputer() })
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

    // Test syncDesktopInventorySnapshot PUT
    mocks.getDesktopOwnerState.mockResolvedValueOnce({ ...mac1, signedInventory: signedInv })
    mocks.apiFetch.mockResolvedValueOnce({ ok: true })
    expect(await syncDesktopInventorySnapshot("Mac #1")).toBe(mac1.revocationList.issuedAt)

    // Test TrustedDevicesTab emits ownerAuthRequired when mobile/web cert is expired (RT-P2-2)
    mocks.emitOwnerAuthRequired.mockClear()
    mocks.isTauri = false
    mocks.isDesktop = false
    mocks.desktopAvailable = false
    mocks.getStoredDeviceAuth.mockResolvedValueOnce({
      ownerUserId: "u-1",
      ownerRootPubKey: primaryKey.pubKey,
      deviceKeyId: "k-expired",
      minRevocationRev: 0,
      cert: {
        ownerUserId: "u-1",
        expiresAt: Date.now() - 1_000,
        maxLifetimeExp: Date.now() + 86_400_000,
      },
    })
    mocks.apiFetch.mockResolvedValueOnce({
      inventory: {
        rootKeyId: primaryKey.keyId,
        rootPubKey: primaryKey.pubKey,
        primaryDeviceLabel: "Mac #1",
        revocationRev: 1,
        trustedDevices: [],
        ownerAuth: signedInv,
      },
      revocationList: mac1.revocationList,
    })
    const qc2 = new QueryClient({ defaultOptions: { queries: { retry: false } } })
    const tabView = render(
      <QueryClientProvider client={qc2}>
        <TrustedDevicesTab enabled />
      </QueryClientProvider>,
    )
    await waitFor(() => expect(mocks.emitOwnerAuthRequired).toHaveBeenCalledTimes(1))
    expect(mocks.clearStoredDeviceCert).toHaveBeenCalledWith("u-1")
    tabView.unmount()

    // Track B P1-1: Verified CRL revocation purges IDB cert & triggers blocking modal
    mocks.emitOwnerAuthRequired.mockClear()
    mocks.clearStoredDeviceCert.mockClear()
    const signedCrlWithRevoked = await primaryKey.signCrl(2, ["k-revoked-device"])
    mocks.getStoredDeviceAuth.mockResolvedValueOnce({
      ownerUserId: "u-1",
      ownerRootPubKey: primaryKey.pubKey,
      deviceKeyId: "k-revoked-device",
      minRevocationRev: 1,
      cert: {
        ownerUserId: "u-1",
        expiresAt: Date.now() + 86_400_000,
        maxLifetimeExp: Date.now() + 30 * 86_400_000,
      },
    })
    mocks.apiFetch.mockResolvedValueOnce({
      inventory: {
        rootKeyId: primaryKey.keyId,
        rootPubKey: primaryKey.pubKey,
        primaryDeviceLabel: "Mac #1",
        revocationRev: 2,
        trustedDevices: [],
        ownerAuth: signedInv,
      },
      revocationList: signedCrlWithRevoked,
    })
    const qcRev = new QueryClient({ defaultOptions: { queries: { retry: false } } })
    const revView = render(
      <QueryClientProvider client={qcRev}>
        <TrustedDevicesTab enabled />
      </QueryClientProvider>,
    )
    await waitFor(() => expect(mocks.clearStoredDeviceCert).toHaveBeenCalledWith("u-1"))
    expect(mocks.emitOwnerAuthRequired).toHaveBeenCalledTimes(1)
    revView.unmount()

    // Explicit opt-in: unpinned Desktop does NOT touch Keychain until Turn on device protection is clicked
    // AND requires OS native confirmation dialog (`prepareEnableProtectionOnDesktop` -> PUT -> `commitPrimaryOnDesktop`)
    vi.clearAllMocks()
    mocks.isTauri = true
    mocks.isDesktop = true
    mocks.desktopAvailable = true
    mocks.apiFetch.mockResolvedValueOnce({
      inventory: { revocationRev: 0, trustedDevices: [] },
      revocationList: null,
    })
    const qc3 = new QueryClient({ defaultOptions: { queries: { retry: false } } })
    const optInView = render(
      <QueryClientProvider client={qc3}>
        <TrustedDevicesTab enabled />
      </QueryClientProvider>,
    )
    const enableBtn = await optInView.findByRole("button", { name: "Turn on device protection" })
    expect(mocks.getDesktopOwnerState).not.toHaveBeenCalled()
    expect(mocks.emitOwnerAuthRequired).not.toHaveBeenCalled()
    // Cancel OS confirmation -> 0 PUT /inventory, 0 commit, 0 toast
    mocks.prepareEnableProtectionOnDesktop.mockResolvedValueOnce({ status: "cancelled" })
    fireEvent.click(enableBtn)
    await waitFor(() => expect(mocks.prepareEnableProtectionOnDesktop).toHaveBeenCalledTimes(1))
    expect(mocks.commitPrimaryOnDesktop).not.toHaveBeenCalled()
    expect(mocks.toastSuccess).not.toHaveBeenCalled()

    // Confirm OS dialog -> PUT /inventory -> commitPrimaryOnDesktop -> toast success
    mocks.prepareEnableProtectionOnDesktop.mockResolvedValueOnce({
      status: "ready",
      keyId: primaryKey.keyId,
      state: { ...mac1, signedInventory: signedInv },
    })
    mocks.commitPrimaryOnDesktop.mockResolvedValueOnce({ status: "bootstrapped", keyId: primaryKey.keyId })
    mocks.apiFetch.mockResolvedValueOnce({ ok: true })
    mocks.apiFetch.mockResolvedValueOnce({
      inventory: {
        rootKeyId: primaryKey.keyId,
        rootPubKey: primaryKey.pubKey,
        primaryDeviceLabel: "Mac #1",
        revocationRev: 1,
        trustedDevices: [],
        ownerAuth: signedInv,
      },
      revocationList: mac1.revocationList,
    })
    fireEvent.click(enableBtn)
    await waitFor(() => expect(mocks.toastSuccess).toHaveBeenCalledWith("Device protection turned on"))
    expect(mocks.commitPrimaryOnDesktop).toHaveBeenCalledTimes(1)
    optInView.unmount()
  })
})
