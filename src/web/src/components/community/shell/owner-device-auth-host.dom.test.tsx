import React from "react"
import { beforeAll, beforeEach, describe, expect, it, vi } from "vitest"
import { QueryClient, QueryClientProvider } from "@tanstack/react-query"
import {
  OWNER_ALL_DELEGATABLE_SCOPES,
  OWNER_AUTH_CTRL_DOMAIN,
  OWNER_REVOCATION_MAX_TTL_MS,
  buildOwnerSigningInput,
  bytesToBase64Url,
  computeOwnerKeyId,
  computeOwnerPayloadHash,
  type OwnerDeviceWsFrame,
} from "@alook/shared/owner-auth"
import {
  clearDesktopOwnerAuthCaches,
  resetOwnerStubForTest,
  setActiveOwnerWsSender,
  type OwnerAuthRequiredEvent,
} from "@/lib/owner-auth/egress-stub"
import { useOwnerAuthHostGate } from "@/hooks/community/use-owner-auth-host-gate"
import { act, fireEvent, render, waitFor } from "@/test/react-dom-harness"
import { OwnerDeviceAuthHost } from "./owner-device-auth-host"

type AuthRequiredListener = (event: OwnerAuthRequiredEvent) => void
type DeviceRequestListener = (frame: Extract<OwnerDeviceWsFrame, { type: "owner_device:request" }>) => void
type DeviceSubmitListener = (frame: Extract<OwnerDeviceWsFrame, { type: "owner_device:submit" }>) => void
type DeviceRejectListener = (frame: Extract<OwnerDeviceWsFrame, { type: "owner_device:reject" }>) => void

const mocks = vi.hoisted(() => ({
  apiFetch: vi.fn(),
  trackAnalyticsEvent: vi.fn(),
  toastSuccess: vi.fn(),
  toastWarning: vi.fn(),
  toastError: vi.fn(),
  signOut: vi.fn(async () => ({ error: null })),
  wsSend: vi.fn(),
  accessConnected: true,
  hasAuthorizedDeviceCertHint: vi.fn(() => true),
  authRequiredListener: null as AuthRequiredListener | null,
  deviceRequestListener: null as DeviceRequestListener | null,
  deviceSubmitListener: null as DeviceSubmitListener | null,
  deviceRejectListener: null as DeviceRejectListener | null,
  isDesktopOwnerAuthAvailable: vi.fn(() => false),
  isWebCryptoEd25519Supported: vi.fn(async () => true),
  getDesktopOwnerState: vi.fn(),
  startDevicePairingOnDesktop: vi.fn(),
  cancelDeviceChallengeOnDesktop: vi.fn(async () => true),
  finishDevicePairingOnDesktop: vi.fn(),
  renewDeviceCertOnDesktop: vi.fn(),
  prepareRebindPrimaryOnDesktop: vi.fn(),
  commitPrimaryOnDesktop: vi.fn(),
  getStoredDeviceAuth: vi.fn(async () => null as unknown),
  clearStoredDeviceCert: vi.fn(async () => undefined),
  requestDeviceApproval: vi.fn(),
  maybeSilentRenewCert: vi.fn(async () => ({ status: "skipped" as const, reason: "fresh" })),
  sendDeviceChallenge: vi.fn(() => true),
  sendDeviceApprove: vi.fn(() => true),
  sendDeviceReject: vi.fn(() => true),
  syncDesktopInventorySnapshot: vi.fn(async () => Date.now() as number | null),
}))

vi.mock("sonner", () => ({
  toast: { success: mocks.toastSuccess, warning: mocks.toastWarning, error: mocks.toastError },
}))

vi.mock("@/lib/auth-client", () => ({
  signOut: mocks.signOut,
}))

vi.mock("@/lib/analytics-foundation", async (importOriginal) => ({
  ...await importOriginal<typeof import("@/lib/analytics-foundation")>(),
  trackAnalyticsEvent: mocks.trackAnalyticsEvent,
}))

vi.mock("@/lib/api/client", async (importOriginal) => ({
  ...await importOriginal<typeof import("@/lib/api/client")>(),
  apiFetch: mocks.apiFetch,
}))

vi.mock("@/stores/community/runtime", () => ({
  useCommunityRuntime: () => ({ transport: { send: mocks.wsSend } }),
}))

vi.mock("@/stores/community/ws", () => ({
  useCommunityWsStore: (selector: (state: { accessConnected: boolean }) => unknown) =>
    selector({ accessConnected: mocks.accessConnected }),
}))

vi.mock("@/hooks/community/use-owner-security-inventory", async (importOriginal) => ({
  ...await importOriginal<typeof import("@/hooks/community/use-owner-security-inventory")>(),
  syncDesktopInventorySnapshot: mocks.syncDesktopInventorySnapshot,
}))

const authListeners = new Set<AuthRequiredListener>()

vi.mock("@/lib/owner-auth/egress-stub", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/lib/owner-auth/egress-stub")>()
  return {
    ...actual,
    onOwnerAuthRequired: (cb: AuthRequiredListener) => {
      mocks.authRequiredListener = cb
      authListeners.add(cb)
      return () => { authListeners.delete(cb) }
    },
    emitOwnerAuthRequired: (event: OwnerAuthRequiredEvent) => {
      for (const cb of authListeners) cb(event)
    },
  }
})

vi.mock("@/lib/owner-auth/device-auth", async (importOriginal) => ({
  ...await importOriginal<typeof import("@/lib/owner-auth/device-auth")>(),
  isWebCryptoEd25519Supported: mocks.isWebCryptoEd25519Supported,
  getStoredDeviceAuth: mocks.getStoredDeviceAuth,
  clearStoredDeviceCert: mocks.clearStoredDeviceCert,
  requestDeviceApproval: mocks.requestDeviceApproval,
  maybeSilentRenewCert: mocks.maybeSilentRenewCert,
}))

vi.mock("@/lib/owner-auth/owner-signer", () => ({
  isDesktopOwnerAuthAvailable: mocks.isDesktopOwnerAuthAvailable,
  getDesktopOwnerState: mocks.getDesktopOwnerState,
  startDevicePairingOnDesktop: mocks.startDevicePairingOnDesktop,
  cancelDeviceChallengeOnDesktop: mocks.cancelDeviceChallengeOnDesktop,
  finishDevicePairingOnDesktop: mocks.finishDevicePairingOnDesktop,
  renewDeviceCertOnDesktop: mocks.renewDeviceCertOnDesktop,
  prepareRebindPrimaryOnDesktop: mocks.prepareRebindPrimaryOnDesktop,
  commitPrimaryOnDesktop: mocks.commitPrimaryOnDesktop,
  bootstrapLocalDaemonOwnerTrust: vi.fn(async () => ({ status: "bootstrapped" })),
  resolveCurrentOwnerHandle: vi.fn(() => "@gus#1813"),
  sendDeviceChallenge: mocks.sendDeviceChallenge,
  sendDeviceApprove: mocks.sendDeviceApprove,
  sendDeviceReject: mocks.sendDeviceReject,
  subscribeOwnerDeviceRequests: (cb: DeviceRequestListener) => {
    mocks.deviceRequestListener = cb
    return vi.fn()
  },
  subscribeOwnerDeviceSubmits: (cb: DeviceSubmitListener) => {
    mocks.deviceSubmitListener = cb
    return vi.fn()
  },
  subscribeOwnerDeviceRejects: (cb: DeviceRejectListener) => {
    mocks.deviceRejectListener = cb
    return vi.fn()
  },
}))

let primaryPub = ""
let primaryKeyId = ""
let primaryPriv: CryptoKey
let otherPub = ""
let otherKeyId = ""

beforeAll(async () => {
  const kp1 = (await crypto.subtle.generateKey("Ed25519", true, ["sign", "verify"])) as CryptoKeyPair
  primaryPriv = kp1.privateKey
  const raw1 = new Uint8Array(await crypto.subtle.exportKey("raw", kp1.publicKey))
  primaryPub = bytesToBase64Url(raw1)
  primaryKeyId = await computeOwnerKeyId(raw1)

  const kp2 = (await crypto.subtle.generateKey("Ed25519", true, ["sign", "verify"])) as CryptoKeyPair
  const raw2 = new Uint8Array(await crypto.subtle.exportKey("raw", kp2.publicKey))
  otherPub = bytesToBase64Url(raw2)
  otherKeyId = await computeOwnerKeyId(raw2)
})

async function signedPrimaryInventory() {
  const iat = Date.now()
  const exp = iat + 60_000
  const nonce = "inv_nonce_1234567890"
  const payloadHash = await computeOwnerPayloadHash({
    type: "owner:inventory",
    ownerUserId: "u-1",
    primaryDeviceLabel: "Mac #1",
    trustedDevices: [],
  })
  const input = buildOwnerSigningInput(OWNER_AUTH_CTRL_DOMAIN, {
    v: 1, keyId: primaryKeyId, ownerUserId: "u-1", scope: "owner:inventory",
    nonce, iat, exp, payloadHash, minRevocationRev: 1,
  })
  const sig = bytesToBase64Url(new Uint8Array(
    await crypto.subtle.sign("Ed25519", primaryPriv, new TextEncoder().encode(input)),
  ))
  return {
    rootKeyId: primaryKeyId,
    rootPubKey: primaryPub,
    primaryDeviceLabel: "Mac #1",
    revocationRev: 1,
    trustedDevices: [],
    ownerAuth: {
      v: 1 as const, alg: "ed25519" as const, keyId: primaryKeyId, pubKey: primaryPub,
      ownerUserId: "u-1", scope: "owner:inventory" as const, nonce, iat, exp, payloadHash, sig, minRevocationRev: 1,
    },
  }
}

describe("OwnerDeviceAuthHost non-dismissible blocking modal & desktop approval", () => {
  beforeEach(() => {
    vi.clearAllMocks()
    resetOwnerStubForTest()
    mocks.accessConnected = true
    setActiveOwnerWsSender(mocks.wsSend)
    mocks.isDesktopOwnerAuthAvailable.mockReturnValue(false)
    mocks.isWebCryptoEd25519Supported.mockResolvedValue(true)
  })

  it("opens non-dismissible blocking modal on mobile/web when Trusted Devices is enabled, pairs with 6-digit code, auto-unlocks on Allow, and supports Sign out", async () => {
    mocks.apiFetch.mockResolvedValue({
      inventory: { rootKeyId: primaryKeyId, primaryDeviceLabel: "Mac #1", trustedDevices: [] },
      revocationList: null,
      machines: [],
    })
    let resolveApproval!: () => void
    const submitCode = vi.fn(async () => undefined)
    let capturedOpts: {
      onChallenge?: (i: { desktopLabel?: string }) => void
      onWrongCode?: (attemptsLeft: number) => void
    } | undefined
    mocks.requestDeviceApproval.mockImplementation((_send, opts) => {
      capturedOpts = opts
      return {
        requestId: "req_pair_web",
        submitCode,
        cancel: vi.fn(),
        promise: new Promise<void>((r) => { resolveApproval = r }),
      }
    })

    const qc = new QueryClient({ defaultOptions: { queries: { retry: false } } })
    const view = render(
      <React.StrictMode>
        <QueryClientProvider client={qc}>
          <OwnerDeviceAuthHost
            viewerId="u-1"
            initialAuthEvent={{
              kind: "message",
              scope: "message:send",
              pathname: "/api/community/channels/c1/messages",
            }}
          />
        </QueryClientProvider>
      </React.StrictMode>,
    )

    const dialog = await waitFor(() => view.getByTestId("device-verification-blocking-dialog"))
    expect(dialog.closest(".alook-tn")).not.toBeNull()
    expect(view.queryByRole("button", { name: "Close" })).toBeNull()
    expect(view.queryByRole("button", { name: "Cancel" })).toBeNull()
    expect(view.queryByRole("button", { name: "Switch to this computer" })).toBeNull()
    fireEvent.click(view.getByRole("button", { name: "Lost your main computer?" }))
    expect(view.getByText("Replace your main computer")).toBeDefined()
    expect(view.getByText(/Open Alook Desktop on your new computer/)).toBeDefined()
    expect(view.queryByRole("button", { name: "Make this my main computer" })).toBeNull()
    fireEvent.click(view.getByRole("button", { name: "Back" }))

    fireEvent.click(view.getByRole("button", { name: "Sign out" }))
    await waitFor(() => expect(mocks.signOut).toHaveBeenCalledTimes(1))

    // Apple 2FA 6-digit InputOTP flow: Ask computer -> 6 OTP slots -> wrong code retry (with attemptsLeft + refocus) -> auto-unlocks
    fireEvent.click(view.getByRole("button", { name: "Ask computer" }))
    await waitFor(() => expect(mocks.requestDeviceApproval).toHaveBeenCalledTimes(1))
    act(() => { capturedOpts?.onChallenge?.({ desktopLabel: "MacBook Pro" }) })
    const codeInput = await waitFor(() => view.getByTestId("device-verification-code-input"))
    expect(dialog.querySelectorAll('[data-slot="input-otp-slot"]').length).toBe(6)
    expect(dialog.querySelectorAll("hr, [data-slot='separator'], [data-slot='input-otp-separator']").length).toBe(0)
    fireEvent.change(codeInput, { target: { value: "000000" } })
    await waitFor(() => expect(submitCode).toHaveBeenCalledWith("000000"))
    act(() => { capturedOpts?.onWrongCode?.(2) })
    await waitFor(() => expect(view.getByText("Incorrect code. 2 tries left.")).toBeDefined())
    expect(document.activeElement).toBe(codeInput)
    fireEvent.change(codeInput, { target: { value: "111111" } })
    await waitFor(() => expect(submitCode).toHaveBeenCalledWith("111111"))
    act(() => { capturedOpts?.onWrongCode?.(1) })
    await waitFor(() => expect(view.getByText("Incorrect code. 1 try left.")).toBeDefined())
    fireEvent.change(codeInput, { target: { value: "482917" } })
    await waitFor(() => expect(submitCode).toHaveBeenCalledWith("482917"))

    act(() => { resolveApproval() })
    await waitFor(() => expect(view.queryByTestId("device-verification-blocking-dialog")).toBeNull())
    expect(mocks.toastSuccess).toHaveBeenCalledWith("Device approved")
    view.unmount()

    // Explicit inline lockout state (too_many_attempts) with Try again CTA
    let rejectApproval!: (err: Error) => void
    mocks.requestDeviceApproval.mockImplementationOnce((_send, opts) => {
      capturedOpts = opts
      return {
        requestId: "req_pair_locked",
        submitCode,
        cancel: vi.fn(),
        promise: new Promise<void>((_r, rej) => { rejectApproval = rej }),
      }
    })
    const qcLock = new QueryClient({ defaultOptions: { queries: { retry: false } } })
    const lockView = render(
      <QueryClientProvider client={qcLock}>
        <OwnerDeviceAuthHost
          viewerId="u-1"
          initialAuthEvent={{ kind: "message", scope: "message:send", pathname: "/api/community/channels/c1/messages" }}
        />
      </QueryClientProvider>,
    )
    await waitFor(() => expect(lockView.getByTestId("device-verification-blocking-dialog")).toBeDefined())
    fireEvent.click(lockView.getByRole("button", { name: "Ask computer" }))
    await waitFor(() => expect(mocks.requestDeviceApproval).toHaveBeenCalledTimes(2))
    act(() => { rejectApproval(new Error("Device request rejected (too_many_attempts)")) })
    await waitFor(() => expect(lockView.getByText("Too many wrong attempts")).toBeDefined())
    expect(lockView.getByText("Too many wrong tries. Ask your main computer for a new 6-digit code.")).toBeDefined()
    expect(lockView.getByRole("button", { name: "Try again" })).toBeDefined()

    // V12 P1-2: owner_device:status { status: "expired" } ("Device request status: expired") enters code_failed (expired)
    let rejectExpired!: (err: Error) => void
    mocks.requestDeviceApproval.mockImplementationOnce((_send, opts) => {
      capturedOpts = opts
      return {
        requestId: "req_pair_expired",
        submitCode,
        cancel: vi.fn(),
        promise: new Promise<void>((_r, rej) => { rejectExpired = rej }),
      }
    })
    fireEvent.click(lockView.getByRole("button", { name: "Try again" }))
    await waitFor(() => expect(mocks.requestDeviceApproval).toHaveBeenCalledTimes(3))
    act(() => { rejectExpired(new Error("Device request status: expired")) })
    await waitFor(() => expect(lockView.getByText("Verification code expired")).toBeDefined())
    expect(lockView.getByText("This code expired. Ask your main computer for a new 6-digit code.")).toBeDefined()
    expect(lockView.getByRole("button", { name: "Try again" })).toBeDefined()
    lockView.unmount()
  })

  it("P0-COL1: never opens blocking modal on mobile/web when Trusted Devices is disabled (no rootKeyId)", async () => {
    mocks.apiFetch.mockResolvedValue({
      inventory: { revocationRev: 0, trustedDevices: [] },
      revocationList: null,
      machines: [],
    })
    const qc = new QueryClient({ defaultOptions: { queries: { retry: false } } })
    const view = render(
      <QueryClientProvider client={qc}>
        <OwnerDeviceAuthHost
          viewerId="u-unpinned"
          initialAuthEvent={{ kind: "message", scope: "message:send", pathname: "/api/community/channels/c1/messages" }}
        />
      </QueryClientProvider>,
    )
    await waitFor(() => expect(mocks.apiFetch).toHaveBeenCalledTimes(1))
    expect(view.queryByTestId("device-verification-blocking-dialog")).toBeNull()
    view.unmount()
  })

  it("shows blocking modal with Replace your main computer escape hatch on secondary Desktop and unlocks on rebind", async () => {
    mocks.isDesktopOwnerAuthAvailable.mockReturnValue(true)
    const inv = await signedPrimaryInventory()
    const now = Date.now()
    mocks.apiFetch.mockResolvedValue({
      inventory: inv,
      revocationList: {
        v: 1, ownerUserId: "u-1", rev: 1, revokedKeyIds: [],
        issuedAt: now, expiresAt: now + OWNER_REVOCATION_MAX_TTL_MS,
        issuerKeyId: primaryKeyId, issuerSig: "A".repeat(86),
      },
      machines: [],
    })
    const otherState = {
      ownerUserId: "u-1",
      rootKeyId: otherKeyId,
      rootPubKey: otherPub,
      revocationRev: 0,
      trustedDevices: [],
      revocationList: {
        v: 1 as const, ownerUserId: "u-1", rev: 0, revokedKeyIds: [] as string[],
        issuedAt: now, expiresAt: now + OWNER_REVOCATION_MAX_TTL_MS,
        issuerKeyId: otherKeyId, issuerSig: "B".repeat(86),
      },
      signedInventory: inv.ownerAuth,
    }
    mocks.getDesktopOwnerState.mockResolvedValue(otherState)
    mocks.prepareRebindPrimaryOnDesktop.mockResolvedValueOnce({
      status: "ready",
      keyId: otherKeyId,
      state: otherState,
    })
    mocks.commitPrimaryOnDesktop.mockResolvedValueOnce({ status: "rebound", keyId: otherKeyId })

    const qc = new QueryClient({ defaultOptions: { queries: { retry: false } } })
    const view = render(
      <QueryClientProvider client={qc}>
        <OwnerDeviceAuthHost viewerId="u-1" />
      </QueryClientProvider>,
    )

    await waitFor(() => expect(view.getByTestId("device-verification-blocking-dialog")).toBeDefined())
    expect(view.getByRole("button", { name: "Sign out" })).toBeDefined()
    expect(view.queryByRole("button", { name: "Switch to this computer" })).toBeNull()
    fireEvent.click(view.getByRole("button", { name: "Lost your main computer?" }))
    expect(view.getByText("Replace your main computer?")).toBeDefined()
    expect(view.getByText(/Only do this if Mac #1 is permanently lost or replaced/)).toBeDefined()
    fireEvent.click(view.getByRole("button", { name: "Back" }))
    expect(view.getByRole("button", { name: "Lost your main computer?" })).toBeDefined()
    fireEvent.click(view.getByRole("button", { name: "Lost your main computer?" }))
    fireEvent.click(view.getByRole("button", { name: "Make this my main computer" }))
    await waitFor(() => expect(mocks.prepareRebindPrimaryOnDesktop).toHaveBeenCalledTimes(1))
    expect(mocks.syncDesktopInventorySnapshot).toHaveBeenCalledWith(
      expect.any(String),
      otherState,
      { replaceRoot: true },
    )
    expect(mocks.commitPrimaryOnDesktop).toHaveBeenCalledTimes(1)
    await waitFor(() => expect(view.queryByTestId("device-verification-blocking-dialog")).toBeNull())
    expect(mocks.toastSuccess).toHaveBeenCalledWith("This computer is now your main computer")
    view.unmount()

    // Claudette P0-2: Paired Secondary Desktop with valid non-expired IDB cert stays unlocked on reload
    mocks.getStoredDeviceAuth.mockResolvedValueOnce({
      ownerUserId: "u-1",
      ownerRootPubKey: primaryPub,
      deviceKeyId: otherKeyId,
      minRevocationRev: 1,
      cert: {
        ownerUserId: "u-1",
        expiresAt: now + 86_400_000,
        maxLifetimeExp: now + 30 * 86_400_000,
      },
    })
    const qcPaired = new QueryClient({ defaultOptions: { queries: { retry: false } } })
    const pairedView = render(
      <QueryClientProvider client={qcPaired}>
        <OwnerDeviceAuthHost viewerId="u-1" />
      </QueryClientProvider>,
    )
    await waitFor(() => expect(mocks.getStoredDeviceAuth).toHaveBeenCalled())
    expect(pairedView.queryByTestId("device-verification-blocking-dialog")).toBeNull()
    pairedView.unmount()
  })

  it("primary Desktop responds to pair request/reveal and refreshes stale CRL via cloud inventory sync", async () => {
    mocks.isDesktopOwnerAuthAvailable.mockReturnValue(true)
    const inv = await signedPrimaryInventory()
    const now = Date.now()
    const primaryState = {
      ownerUserId: "u-1",
      rootKeyId: primaryKeyId,
      rootPubKey: primaryPub,
      revocationRev: 1,
      trustedDevices: [],
      revocationList: {
        v: 1, ownerUserId: "u-1", rev: 1, revokedKeyIds: [],
        issuedAt: now, expiresAt: now + OWNER_REVOCATION_MAX_TTL_MS,
        issuerKeyId: primaryKeyId, issuerSig: "A".repeat(86),
      },
    }
    mocks.apiFetch.mockResolvedValue({
      inventory: inv,
      revocationList: { ...primaryState.revocationList, issuedAt: now - 5 * 86_400_000 },
      machines: [],
    })
    mocks.getDesktopOwnerState.mockResolvedValue(primaryState)
    mocks.startDevicePairingOnDesktop.mockResolvedValue({
      status: "started",
      requestId: "req_pair_1",
      code: "482917",
      pakeA: "P".repeat(87),
      ownerRootPubKey: primaryPub,
      rootKeyId: primaryKeyId,
      desktopLabel: "Mac #1",
    })
    mocks.finishDevicePairingOnDesktop
      .mockResolvedValueOnce({ status: "wrong_code", attemptsLeft: 2 })
      .mockResolvedValueOnce({
        status: "approved",
        minRevocationRev: 1,
        confirmA: "C".repeat(43),
        cert: {
          v: 1, ownerUserId: "u-1", deviceKeyId: otherKeyId, devicePubKey: otherPub, deviceLabel: "iPhone",
          allowedScopes: OWNER_ALL_DELEGATABLE_SCOPES, issuedAt: now, expiresAt: now + 86_400_000,
          enrolledAt: now, maxLifetimeExp: now + 90 * 86_400_000, issuerKeyId: primaryKeyId, issuerSig: "S".repeat(86),
        },
      })

    const qc = new QueryClient({ defaultOptions: { queries: { retry: false } } })
    const view = render(
      <QueryClientProvider client={qc}>
        <OwnerDeviceAuthHost viewerId="u-1" />
      </QueryClientProvider>,
    )

    await waitFor(() => expect(mocks.syncDesktopInventorySnapshot).toHaveBeenCalledTimes(1))
    expect(view.queryByTestId("device-verification-blocking-dialog")).toBeNull()

    // 1. Incoming pair request invokes OS-native Allow directly (single Allow!) -> sends challenge -> shows 6-digit code
    act(() => {
      mocks.deviceRequestListener?.({
        type: "owner_device:request",
        requestId: "req_pair_1",
        kind: "pair",
        deviceLabel: "iPhone",
        requestedScopes: OWNER_ALL_DELEGATABLE_SCOPES,
      })
    })
    await waitFor(() => expect(mocks.startDevicePairingOnDesktop).toHaveBeenCalledTimes(1))
    await waitFor(() => expect(mocks.sendDeviceChallenge).toHaveBeenCalledTimes(1))
    const prompt = await waitFor(() => view.getByTestId("desktop-approval-prompt-dialog"))
    expect(prompt.closest(".alook-tn")).not.toBeNull()
    expect(view.getByText("482")).toBeDefined()
    expect(view.getByText("917")).toBeDefined()

    // 2. Wrong code submit -> sends wrong_code reject and keeps 6-digit card open
    act(() => {
      mocks.deviceSubmitListener?.({
        type: "owner_device:submit",
        requestId: "req_pair_1",
        devicePubKey: otherPub,
        deviceKeyId: otherKeyId,
        deviceLabel: "iPhone",
        pakeB: "P".repeat(87),
        confirmB: "B".repeat(43),
      })
    })
    await waitFor(() => expect(mocks.sendDeviceReject).toHaveBeenCalledWith({
      requestId: "req_pair_1", reason: "wrong_code", attemptsLeft: 2,
    }))
    expect(view.getByText("482")).toBeDefined()

    // 4. Correct code submit -> auto-approves with confirmA (0 second OS prompt) & closes card
    act(() => {
      mocks.deviceSubmitListener?.({
        type: "owner_device:submit",
        requestId: "req_pair_1",
        devicePubKey: otherPub,
        deviceKeyId: otherKeyId,
        deviceLabel: "iPhone",
        pakeB: "P".repeat(87),
        confirmB: "B".repeat(43),
      })
    })
    await waitFor(() => expect(mocks.sendDeviceApprove).toHaveBeenCalledTimes(1))
    await waitFor(() => expect(view.queryByTestId("desktop-approval-prompt-dialog")).toBeNull())
    expect(mocks.toastSuccess).toHaveBeenCalledWith("Device approved")
    view.unmount()
  })

  it("V11 Track B P1-1: Web/Mobile checks CRL/root mismatch on reload independent of 7d renew, purging cert", async () => {
    mocks.isDesktopOwnerAuthAvailable.mockReturnValue(false)
    const now = Date.now()
    // Cert was issued 1 day ago (NOT due for 7-day silent renew!), but rootPubKey rotated -> MUST purge & prompt!
    mocks.getStoredDeviceAuth.mockResolvedValue({
      ownerUserId: "u-1",
      ownerRootPubKey: otherPub,
      deviceKeyId: "k-web-1",
      minRevocationRev: 1,
      cert: {
        ownerUserId: "u-1",
        expiresAt: now + 13 * 86_400_000,
        maxLifetimeExp: now + 89 * 86_400_000,
      },
    })
    mocks.apiFetch.mockResolvedValue({
      inventory: {
        rootKeyId: primaryKeyId,
        rootPubKey: primaryPub,
        primaryDeviceLabel: "Mac #1",
        revocationRev: 2,
        trustedDevices: [],
      },
      revocationList: null,
    })
    const qc = new QueryClient({ defaultOptions: { queries: { retry: false } } })
    const view = render(
      <QueryClientProvider client={qc}>
        <OwnerDeviceAuthHost viewerId="u-1" />
      </QueryClientProvider>,
    )
    await waitFor(() => expect(mocks.clearStoredDeviceCert).toHaveBeenCalledWith("u-1"))
    view.unmount()
  })

  it("V15 P0-2: immediately mounts & opens blocking modal on cold /c boot for unpaired Web/Mobile & Secondary Desktop (even pre-WS), and stays silent when unprotected", async () => {
    resetOwnerStubForTest()
    mocks.getStoredDeviceAuth.mockResolvedValue(null)

    function GatedHost({ viewerId, desktop }: { viewerId: string; desktop: boolean }) {
      const gate = useOwnerAuthHostGate(viewerId, desktop)
      return gate.shouldMount
        ? <OwnerDeviceAuthHost viewerId={viewerId} initialAuthEvent={gate.initialAuthEvent} />
        : <div data-testid="host-not-mounted" />
    }

    // (a) Brand-new unpaired Web/Mobile on protected account -> immediately mounts & opens blocking modal on /c boot!
    mocks.isDesktopOwnerAuthAvailable.mockReturnValue(false)
    mocks.apiFetch.mockResolvedValue({
      inventory: { rootKeyId: primaryKeyId, primaryDeviceLabel: "Mac #1", trustedDevices: [] },
      revocationList: null,
    })
    const qcWeb = new QueryClient({ defaultOptions: { queries: { retry: false } } })
    const webView = render(
      <QueryClientProvider client={qcWeb}>
        <GatedHost viewerId="u-cold-web" desktop={false} />
      </QueryClientProvider>,
    )
    await waitFor(() => expect(webView.getByTestId("device-verification-blocking-dialog")).toBeDefined())
    webView.unmount()

    // (b) Brand-new unpaired Secondary Desktop on /c BEFORE accessConnected === true -> immediately opens blocking modal
    // AND V16 P1-2: disables "Ask computer" until authenticated WS is ready (never enters "waiting" or emits pre-auth frame)
    clearDesktopOwnerAuthCaches()
    mocks.accessConnected = false
    setActiveOwnerWsSender(null)
    mocks.isDesktopOwnerAuthAvailable.mockReturnValue(true)
    const inv = await signedPrimaryInventory()
    const now = Date.now()
    mocks.apiFetch.mockResolvedValue({
      inventory: inv,
      revocationList: {
        v: 1, ownerUserId: "u-1", rev: 1, revokedKeyIds: [],
        issuedAt: now, expiresAt: now + OWNER_REVOCATION_MAX_TTL_MS,
        issuerKeyId: primaryKeyId, issuerSig: "A".repeat(86),
      },
    })
    mocks.getDesktopOwnerState.mockResolvedValue({
      ownerUserId: "u-1",
      rootKeyId: otherKeyId,
      rootPubKey: otherPub,
      revocationRev: 0,
      trustedDevices: [],
      revocationList: {
        v: 1, ownerUserId: "u-1", rev: 0, revokedKeyIds: [],
        issuedAt: now, expiresAt: now + OWNER_REVOCATION_MAX_TTL_MS,
        issuerKeyId: otherKeyId, issuerSig: "B".repeat(86),
      },
    })
    const qcSec = new QueryClient({ defaultOptions: { queries: { retry: false } } })
    const secView = render(
      <QueryClientProvider client={qcSec}>
        <GatedHost viewerId="u-1" desktop />
      </QueryClientProvider>,
    )
    await waitFor(() => expect(secView.getByTestId("device-verification-blocking-dialog")).toBeDefined())
    const askBtnPreAuth = secView.getByRole("button", { name: "Ask computer" }) as HTMLButtonElement
    expect(askBtnPreAuth.disabled).toBe(true)
    expect(askBtnPreAuth.getAttribute("aria-busy")).toBe("true")
    fireEvent.click(askBtnPreAuth)
    expect(mocks.requestDeviceApproval).not.toHaveBeenCalled()
    expect(mocks.wsSend).not.toHaveBeenCalled()
    expect(secView.queryByText(/Waiting for approval/)).toBeNull()
    secView.unmount()

    // (c) Unprotected Web/Mobile (!rootKeyId) -> NEVER mounts host or opens modal!
    clearDesktopOwnerAuthCaches()
    mocks.accessConnected = true
    setActiveOwnerWsSender(mocks.wsSend)
    mocks.isDesktopOwnerAuthAvailable.mockReturnValue(false)
    mocks.apiFetch.mockResolvedValue({
      inventory: { revocationRev: 0, trustedDevices: [] },
      revocationList: null,
    })
    const qcUnp = new QueryClient({ defaultOptions: { queries: { retry: false } } })
    const unpView = render(
      <QueryClientProvider client={qcUnp}>
        <GatedHost viewerId="u-cold-unprotected" desktop={false} />
      </QueryClientProvider>,
    )
    await waitFor(() => expect(mocks.apiFetch).toHaveBeenCalled())
    expect(unpView.getByTestId("host-not-mounted")).toBeDefined()
    expect(unpView.queryByTestId("device-verification-blocking-dialog")).toBeNull()
    unpView.unmount()
  })

  it("V16 P1-3: hydrated IDB cert with cleared localStorage mounts host silently when valid and blocks immediately when root-mismatched", async () => {
    resetOwnerStubForTest()
    mocks.accessConnected = true
    setActiveOwnerWsSender(mocks.wsSend)
    mocks.isDesktopOwnerAuthAvailable.mockReturnValue(false)
    const now = Date.now()

    function GatedHost({ viewerId }: { viewerId: string }) {
      const gate = useOwnerAuthHostGate(viewerId, false)
      return gate.shouldMount
        ? (
          <div data-testid="host-mounted">
            <OwnerDeviceAuthHost viewerId={viewerId} initialAuthEvent={gate.initialAuthEvent} />
          </div>
        )
        : <div data-testid="host-not-mounted" />
    }

    // (a) Valid IDB cert + cleared localStorage -> mounts host silently (zero modal flash) and triggers silent renew check
    mocks.getStoredDeviceAuth.mockResolvedValue({
      ownerUserId: "u-hyd-ok",
      ownerRootPubKey: primaryPub,
      deviceKeyId: "k-web-valid",
      minRevocationRev: 1,
      cert: {
        ownerUserId: "u-hyd-ok",
        expiresAt: now + 10 * 86_400_000,
        maxLifetimeExp: now + 80 * 86_400_000,
      },
    })
    mocks.apiFetch.mockResolvedValue({
      inventory: {
        rootKeyId: primaryKeyId,
        rootPubKey: primaryPub,
        primaryDeviceLabel: "Mac #1",
        revocationRev: 1,
        trustedDevices: [],
      },
      revocationList: null,
    })
    const qcOk = new QueryClient({ defaultOptions: { queries: { retry: false } } })
    const okView = render(
      <QueryClientProvider client={qcOk}>
        <GatedHost viewerId="u-hyd-ok" />
      </QueryClientProvider>,
    )
    await waitFor(() => expect(okView.getByTestId("host-mounted")).toBeDefined())
    await waitFor(() => expect(mocks.maybeSilentRenewCert).toHaveBeenCalled())
    expect(okView.queryByTestId("device-verification-blocking-dialog")).toBeNull()
    expect(mocks.clearStoredDeviceCert).not.toHaveBeenCalled()
    okView.unmount()

    // (b) Root-mismatched / revoked IDB cert + cleared localStorage -> mounts host, clears IDB, and pops blocking modal immediately!
    resetOwnerStubForTest()
    vi.clearAllMocks()
    mocks.accessConnected = true
    setActiveOwnerWsSender(mocks.wsSend)
    mocks.isDesktopOwnerAuthAvailable.mockReturnValue(false)
    mocks.isWebCryptoEd25519Supported.mockResolvedValue(true)
    mocks.getStoredDeviceAuth.mockResolvedValue({
      ownerUserId: "u-hyd-rev",
      ownerRootPubKey: otherPub,
      deviceKeyId: "k-web-revoked",
      minRevocationRev: 1,
      cert: {
        ownerUserId: "u-hyd-rev",
        expiresAt: now + 10 * 86_400_000,
        maxLifetimeExp: now + 80 * 86_400_000,
      },
    })
    mocks.apiFetch.mockResolvedValue({
      inventory: {
        rootKeyId: primaryKeyId,
        rootPubKey: primaryPub,
        primaryDeviceLabel: "Mac #1",
        revocationRev: 2,
        trustedDevices: [],
      },
      revocationList: null,
    })
    const qcRev = new QueryClient({ defaultOptions: { queries: { retry: false } } })
    const revView = render(
      <QueryClientProvider client={qcRev}>
        <GatedHost viewerId="u-hyd-rev" />
      </QueryClientProvider>,
    )
    await waitFor(() => expect(mocks.clearStoredDeviceCert).toHaveBeenCalledWith("u-hyd-rev"))
    await waitFor(() => expect(revView.getByTestId("device-verification-blocking-dialog")).toBeDefined())
    revView.unmount()
  })
})
