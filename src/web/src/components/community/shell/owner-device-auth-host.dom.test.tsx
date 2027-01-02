import React from "react"
import { beforeAll, beforeEach, describe, expect, it, vi } from "vitest"
import { CancelledError, QueryClient, QueryClientProvider } from "@tanstack/react-query"
import { OWNER_ALL_DELEGATABLE_SCOPES, type OwnerDeviceWsFrame } from "@alook/shared/owner-auth"
import {
  OWNER_DEVICE_CERT_HINT_PREFIX,
  clearDesktopOwnerAuthCaches,
  dispatchIncomingOwnerSecurityChangedFrame,
  emitOwnerTrustedDevicesChanged,
  getAccountProtectionEnabled,
  rememberActiveOwnerUserId,
  resetOwnerStubForTest,
  setAccountProtectionEnabled,
  setActiveOwnerWsSender,
  setDesktopRole,
  setDeviceCertHint,
  type OwnerAuthRequiredEvent,
} from "@/lib/owner-auth/egress-stub"
import { OWNER_DEVICE_AUTH_BROADCAST_CHANNEL } from "@/lib/owner-auth/device-auth"
import { useOwnerAuthHostGate } from "@/hooks/community/use-owner-auth-host-gate"
import { fetchOwnerSecurityServer } from "@/hooks/community/use-owner-security-inventory"
import { createOwnerKeyFixture, type OwnerKeyFixture } from "@/test/owner-auth-fixtures"
import { act, fireEvent, render, screen, waitFor } from "@/test/react-dom-harness"
import { OwnerDeviceAuthHost } from "./owner-device-auth-host"

type AuthRequiredListener = (event: OwnerAuthRequiredEvent) => void
type DeviceFrameListener = (frame: OwnerDeviceWsFrame) => void

const mocks = vi.hoisted(() => ({
  apiFetch: vi.fn(),
  trackAnalyticsEvent: vi.fn(),
  toastSuccess: vi.fn(),
  toastWarning: vi.fn(),
  toastError: vi.fn(),
  signOut: vi.fn(async () => ({ error: null })),
  wsSend: vi.fn(),
  accessConnected: true,
  deviceFrameListener: null as DeviceFrameListener | null,
  isDesktopOwnerAuthAvailable: vi.fn(() => false),
  isWebCryptoEd25519Supported: vi.fn(async () => true),
  getDesktopOwnerState: vi.fn(),
  startDevicePairingOnDesktop: vi.fn(),
  cancelDeviceChallengeOnDesktop: vi.fn(async () => true),
  finishDevicePairingOnDesktop: vi.fn(),
  renewDeviceCertOnDesktop: vi.fn(),
  prepareDesktopPrimarySetup: vi.fn(),
  commitPrimaryOnDesktop: vi.fn(),
  getStoredDeviceAuth: vi.fn(async () => null as unknown),
  clearStoredDeviceCert: vi.fn(async () => undefined),
  requestDeviceApproval: vi.fn(),
  maybeSilentRenewCert: vi.fn(
    async (): Promise<{ status: "skipped"; reason: string } | { status: "renewed" }> => ({
      status: "skipped", reason: "fresh",
    }),
  ),
  sendDeviceChallenge: vi.fn(() => true),
  sendDeviceApprove: vi.fn(() => true),
  sendDeviceReject: vi.fn(() => true),
  syncSecondaryDesktopBotCertIfNeeded: vi.fn(async () => "ok" as "ok" | "skipped" | "offline"),
  syncDesktopInventorySnapshot: vi.fn(async () => Date.now() as number | null),
}))

vi.mock("sonner", () => ({
  toast: { success: mocks.toastSuccess, warning: mocks.toastWarning, error: mocks.toastError },
}))

vi.mock("@/lib/auth-client", () => ({ signOut: mocks.signOut }))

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

vi.mock("@/lib/owner-auth/owner-signer", async (importOriginal) => ({
  ...await importOriginal<typeof import("@/lib/owner-auth/owner-signer")>(),
  isDesktopOwnerAuthAvailable: mocks.isDesktopOwnerAuthAvailable,
  getDesktopOwnerState: mocks.getDesktopOwnerState,
  startDevicePairingOnDesktop: mocks.startDevicePairingOnDesktop,
  cancelDeviceChallengeOnDesktop: mocks.cancelDeviceChallengeOnDesktop,
  finishDevicePairingOnDesktop: mocks.finishDevicePairingOnDesktop,
  renewDeviceCertOnDesktop: mocks.renewDeviceCertOnDesktop,
  prepareDesktopPrimarySetup: mocks.prepareDesktopPrimarySetup,
  commitPrimaryOnDesktop: mocks.commitPrimaryOnDesktop,
  bootstrapLocalDaemonOwnerTrust: vi.fn(async () => ({ status: "bootstrapped" })),
  resolveCurrentOwnerHandle: vi.fn(() => "@gus#1813"),
  sendDeviceChallenge: mocks.sendDeviceChallenge,
  sendDeviceApprove: mocks.sendDeviceApprove,
  sendDeviceReject: mocks.sendDeviceReject,
  syncSecondaryDesktopBotCertIfNeeded: mocks.syncSecondaryDesktopBotCertIfNeeded,
  subscribeOwnerDeviceFrames: (cb: DeviceFrameListener) => {
    mocks.deviceFrameListener = cb
    return () => { if (mocks.deviceFrameListener === cb) mocks.deviceFrameListener = null }
  },
}))

let primary: OwnerKeyFixture
let other: OwnerKeyFixture

beforeAll(async () => {
  primary = await createOwnerKeyFixture("u-1")
  other = await createOwnerKeyFixture("u-1")
})

function renderHost(node: React.ReactElement, strict = false) {
  const qc = new QueryClient({ defaultOptions: { queries: { retry: false } } })
  const inner = <QueryClientProvider client={qc}>{node}</QueryClientProvider>
  return { qc, view: render(strict ? <React.StrictMode>{inner}</React.StrictMode> : inner) }
}

function GatedHost({ viewerId, desktop = false }: { viewerId: string; desktop?: boolean }) {
  const gate = useOwnerAuthHostGate(viewerId, desktop)
  return gate.shouldMount
    ? (
      <div data-testid="host-mounted">
        <OwnerDeviceAuthHost viewerId={viewerId} initialAuthEvent={gate.initialAuthEvent} />
      </div>
    )
    : <div data-testid="host-not-mounted" />
}

const msgAuthEvent = {
  kind: "message" as const,
  scope: "message:send",
  pathname: "/api/community/channels/c1/messages",
}

describe("OwnerDeviceAuthHost non-dismissible blocking modal & desktop approval", () => {
  beforeEach(() => {
    vi.clearAllMocks()
    authListeners.clear()
    mocks.deviceFrameListener = null
    resetOwnerStubForTest()
    mocks.accessConnected = true
    setActiveOwnerWsSender(mocks.wsSend)
    mocks.isDesktopOwnerAuthAvailable.mockReturnValue(false)
    mocks.isWebCryptoEd25519Supported.mockResolvedValue(true)
    mocks.sendDeviceChallenge.mockReturnValue(true)
    mocks.sendDeviceApprove.mockReturnValue(true)
    mocks.sendDeviceReject.mockReturnValue(true)
    mocks.getStoredDeviceAuth.mockResolvedValue(null)
  })

  it("opens non-dismissible blocking modal on mobile/web when Trusted Devices is enabled, pairs with 6-digit code, auto-unlocks on Allow, and supports Sign out", async () => {
    mocks.apiFetch.mockResolvedValue({
      inventory: { rootKeyId: primary.keyId, primaryDeviceLabel: "Mac #1", trustedDevices: [] },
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

    const { view } = renderHost(<OwnerDeviceAuthHost viewerId="u-1" initialAuthEvent={msgAuthEvent} />, true)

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

    // Lockout (too_many_attempts) & expired states with Try again CTA
    let rejectApproval!: (err: Error) => void
    mocks.requestDeviceApproval.mockImplementationOnce((_send, opts) => {
      capturedOpts = opts
      return {
        requestId: "req_pair_locked", submitCode, cancel: vi.fn(),
        promise: new Promise<void>((_r, rej) => { rejectApproval = rej }),
      }
    })
    const { view: lockView } = renderHost(<OwnerDeviceAuthHost viewerId="u-1" initialAuthEvent={msgAuthEvent} />)
    await waitFor(() => expect(lockView.getByTestId("device-verification-blocking-dialog")).toBeDefined())
    fireEvent.click(lockView.getByRole("button", { name: "Ask computer" }))
    await waitFor(() => expect(mocks.requestDeviceApproval).toHaveBeenCalledTimes(2))
    act(() => { rejectApproval(new Error("Device request rejected (too_many_attempts)")) })
    await waitFor(() => expect(lockView.getByText("Too many wrong attempts")).toBeDefined())
    expect(lockView.getByText("Too many wrong tries. Ask your main computer for a new 6-digit code.")).toBeDefined()

    let rejectExpired!: (err: Error) => void
    mocks.requestDeviceApproval.mockImplementationOnce((_send, opts) => {
      capturedOpts = opts
      return {
        requestId: "req_pair_expired", submitCode, cancel: vi.fn(),
        promise: new Promise<void>((_r, rej) => { rejectExpired = rej }),
      }
    })
    fireEvent.click(lockView.getByRole("button", { name: "Try again" }))
    await waitFor(() => expect(mocks.requestDeviceApproval).toHaveBeenCalledTimes(3))
    act(() => { rejectExpired(new Error("Device request status: expired")) })
    await waitFor(() => expect(lockView.getByText("Verification code expired")).toBeDefined())
    expect(lockView.getByText("This code expired. Ask your main computer for a new 6-digit code.")).toBeDefined()
    lockView.unmount()
  })

  it("P0-COL1: never opens blocking modal on mobile/web when Trusted Devices is disabled (no rootKeyId)", async () => {
    mocks.apiFetch.mockResolvedValue({
      inventory: { revocationRev: 0, trustedDevices: [] }, revocationList: null, machines: [],
    })
    const { view } = renderHost(<OwnerDeviceAuthHost viewerId="u-unpinned" initialAuthEvent={msgAuthEvent} />)
    await waitFor(() => expect(mocks.apiFetch).toHaveBeenCalledTimes(1))
    expect(view.queryByTestId("device-verification-blocking-dialog")).toBeNull()
    view.unmount()
  })

  it("shows secondary Desktop modal, unlocks on rebind, and covers requester/switch/signOut errors", async () => {
    mocks.isDesktopOwnerAuthAvailable.mockReturnValue(true)
    const { server } = await primary.makeSignedInventory("Mac #1", 1)
    const now = Date.now()
    mocks.apiFetch.mockResolvedValue({ ...server, machines: [] })
    const otherState = other.makeDesktopState([], 0, { signedInventory: server.inventory.ownerAuth })
    mocks.getDesktopOwnerState.mockResolvedValue(otherState)
    mocks.prepareDesktopPrimarySetup.mockResolvedValueOnce({ status: "ready", keyId: other.keyId, state: otherState })
    mocks.commitPrimaryOnDesktop.mockResolvedValueOnce({ status: "rebound", keyId: other.keyId })

    const { view } = renderHost(<OwnerDeviceAuthHost viewerId="u-1" />)
    await waitFor(() => expect(view.getByTestId("device-verification-blocking-dialog")).toBeDefined())
    expect(view.getByRole("button", { name: "Sign out" })).toBeDefined()
    expect(view.queryByRole("button", { name: "Switch to this computer" })).toBeNull()
    fireEvent.click(view.getByRole("button", { name: "Lost your main computer?" }))
    expect(view.getByText("Replace your main computer?")).toBeDefined()
    const replaceDesc = document.querySelector('[data-slot="dialog-description"]')
    expect(replaceDesc?.textContent).toMatch(/Only do this if Mac #1 is permanently lost or replaced/)
    expect(replaceDesc?.querySelector("span.font-medium.text-foreground")?.textContent).toBe("Mac #1")
    fireEvent.click(view.getByRole("button", { name: "Back" }))
    fireEvent.click(view.getByRole("button", { name: "Lost your main computer?" }))
    fireEvent.click(view.getByRole("button", { name: "Make this my main computer" }))
    await waitFor(() => expect(mocks.prepareDesktopPrimarySetup).toHaveBeenCalledTimes(1))
    const replacePut = mocks.apiFetch.mock.calls.find(
      (c) => c[0] === "/api/community/owner-security/inventory" && c[1]?.method === "PUT",
    )
    expect(replacePut).toBeDefined()
    expect(JSON.parse(replacePut![1].body).replaceRoot).toBe(true)
    expect(mocks.commitPrimaryOnDesktop).toHaveBeenCalledTimes(1)
    await waitFor(() => expect(view.queryByTestId("device-verification-blocking-dialog")).toBeNull())
    expect(mocks.toastSuccess).toHaveBeenCalledWith("This computer is now your main computer")
    view.unmount()

    // Paired Secondary Desktop with valid non-expired IDB cert stays unlocked on reload
    clearDesktopOwnerAuthCaches()
    resetOwnerStubForTest()
    setActiveOwnerWsSender(mocks.wsSend)
    mocks.getStoredDeviceAuth.mockReset()
    mocks.getStoredDeviceAuth.mockResolvedValueOnce({
      ownerUserId: "u-1", ownerRootPubKey: primary.pubKey, deviceKeyId: other.keyId, minRevocationRev: 1,
      cert: { ownerUserId: "u-1", expiresAt: now + 86_400_000, maxLifetimeExp: now + 30 * 86_400_000 },
    })
    const { view: pairedView } = renderHost(<OwnerDeviceAuthHost viewerId="u-1" />)
    await waitFor(() => expect(mocks.getStoredDeviceAuth).toHaveBeenCalledTimes(1))
    expect(pairedView.queryByTestId("device-verification-blocking-dialog")).toBeNull()
    pairedView.unmount()

    // Requester offline status, wrong code + submitCode throw, rejected approval, switch ok_sync_pending, signOut error
    clearDesktopOwnerAuthCaches()
    resetOwnerStubForTest()
    setActiveOwnerWsSender(mocks.wsSend)
    mocks.getDesktopOwnerState.mockResolvedValue(null)
    mocks.getStoredDeviceAuth.mockReset()
    mocks.getStoredDeviceAuth.mockResolvedValue(null)
    let latestCb: {
      onChallenge?: (info: { desktopLabel: string }) => void
      onWrongCode?: (n: number) => void
      onStatus?: (s: string) => void
      reject?: (e: Error) => void
      submitCode?: ReturnType<typeof vi.fn>
    } = {}
    mocks.requestDeviceApproval.mockImplementation((_send: unknown, opts: typeof latestCb) => {
      let rejectFn!: (e: Error) => void
      const promise = new Promise((_res, rej) => { rejectFn = rej })
      const submitCode = vi.fn().mockRejectedValueOnce(new Error("bad code"))
      latestCb = { ...opts, reject: rejectFn, submitCode }
      return { requestId: "req_cov", cancel: vi.fn(), submitCode, promise }
    })
    const { view: covView } = renderHost(<OwnerDeviceAuthHost viewerId="u-1" />)
    const askBtn = await waitFor(() => {
      const b = screen.getByRole("button", { name: /ask/i })
      expect(b.hasAttribute("disabled")).toBe(false)
      return b
    })
    fireEvent.click(askBtn)
    await waitFor(() => expect(mocks.requestDeviceApproval).toHaveBeenCalledTimes(1))
    act(() => { latestCb.onStatus?.("desktop_offline") })
    await waitFor(() => expect(document.body.textContent).toMatch(/offline|not open/i))

    fireEvent.click(screen.getByRole("button", { name: /try again/i }))
    await waitFor(() => expect(mocks.requestDeviceApproval).toHaveBeenCalledTimes(2))
    act(() => { latestCb.onChallenge?.({ desktopLabel: "Main Mac" }) })
    act(() => { latestCb.onWrongCode?.(1) })
    const otpInput = await waitFor(() => {
      const el = document.body.querySelector("input") as HTMLInputElement | null
      expect(el).not.toBeNull()
      return el!
    })
    fireEvent.change(otpInput, { target: { value: "123456" } })
    fireEvent.click(screen.getByRole("button", { name: /verify/i }))
    await waitFor(() => expect(latestCb.submitCode).toHaveBeenCalledWith("123456"))
    act(() => { latestCb.reject?.(new Error("Device request rejected (denied)")) })
    await waitFor(() => expect(mocks.toastError).toHaveBeenCalled())

    mocks.signOut.mockRejectedValueOnce(new Error("signout fail"))
    fireEvent.click(screen.getByRole("button", { name: /sign out/i }))
    await waitFor(() => expect(mocks.trackAnalyticsEvent).toHaveBeenCalledWith(expect.objectContaining({
      name: "owner_security.sign_out", outcome: "error",
    })))

    fireEvent.click(screen.getByRole("button", { name: /lost your main computer/i }))
    mocks.prepareDesktopPrimarySetup.mockResolvedValueOnce({ status: "ready", keyId: other.keyId, state: otherState })
    mocks.commitPrimaryOnDesktop.mockResolvedValueOnce({ status: "rebound", daemonSynced: false })
    fireEvent.click(await waitFor(() => screen.getByRole("button", { name: /make this my main computer/i })))
    await waitFor(() => expect(mocks.toastWarning).toHaveBeenCalled())

    Object.defineProperty(document, "visibilityState", { configurable: true, value: "visible" })
    document.dispatchEvent(new Event("visibilitychange"))
    covView.unmount()
  })

  it("primary Desktop responds to pair/renew requests, handles failures, and refreshes stale CRL", async () => {
    mocks.isDesktopOwnerAuthAvailable.mockReturnValue(true)
    const { desktopState: primaryState, server } = await primary.makeSignedInventory("Mac #1", 1)
    const now = Date.now()
    mocks.apiFetch.mockResolvedValue({
      ...server,
      revocationList: { ...primaryState.revocationList, issuedAt: now - 5 * 86_400_000 },
      machines: [],
    })
    mocks.getDesktopOwnerState.mockResolvedValue(primaryState)
    const cert = await primary.issueCert({
      devicePubKey: other.pubKey, deviceKeyId: other.keyId, deviceLabel: "iPhone",
    })
    mocks.startDevicePairingOnDesktop.mockResolvedValueOnce({
      status: "started", requestId: "req_pair_1", code: "482917", pakeA: "P".repeat(87),
      ownerRootPubKey: primary.pubKey, rootKeyId: primary.keyId, desktopLabel: "Mac #1",
    })
    mocks.finishDevicePairingOnDesktop
      .mockResolvedValueOnce({ status: "wrong_code", attemptsLeft: 2 })
      .mockResolvedValueOnce({ status: "approved", minRevocationRev: 1, confirmA: "C".repeat(43), cert })

    const { qc, view } = renderHost(<OwnerDeviceAuthHost viewerId="u-1" />)
    await waitFor(() => expect(mocks.syncDesktopInventorySnapshot).toHaveBeenCalledTimes(1))
    expect(view.queryByTestId("device-verification-blocking-dialog")).toBeNull()

    const submitFrame = (id: string) => ({
      type: "owner_device:submit" as const, requestId: id, devicePubKey: other.pubKey,
      deviceKeyId: other.keyId, deviceLabel: "iPhone", pakeB: "P".repeat(87), confirmB: "B".repeat(43),
    })

    // 1. Happy path pair: wrong_code -> approved
    act(() => {
      mocks.deviceFrameListener?.({
        type: "owner_device:request", requestId: "req_pair_1", kind: "pair",
        deviceLabel: "iPhone", requestedScopes: OWNER_ALL_DELEGATABLE_SCOPES,
      })
    })
    await waitFor(() => expect(mocks.sendDeviceChallenge).toHaveBeenCalledTimes(1))
    const prompt = await waitFor(() => view.getByTestId("desktop-approval-prompt-dialog"))
    expect(prompt.closest(".alook-tn")).not.toBeNull()
    expect(view.getByText("482")).toBeDefined()
    expect(view.getByText("917")).toBeDefined()

    // Colliding 2nd pairing request while activePair is open is rejected immediately (no 180s spin)
    act(() => {
      mocks.deviceFrameListener?.({
        type: "owner_device:request", requestId: "req_pair_collide", kind: "pair", deviceLabel: "iPad 2",
      })
    })
    expect(mocks.sendDeviceReject).toHaveBeenCalledWith({
      requestId: "req_pair_collide", reason: "denied",
    })
    expect(view.getByTestId("desktop-approval-prompt-dialog")).toBeDefined()

    act(() => { mocks.deviceFrameListener?.(submitFrame("req_pair_1")) })
    await waitFor(() => expect(mocks.sendDeviceReject).toHaveBeenCalledWith({
      requestId: "req_pair_1", reason: "wrong_code", attemptsLeft: 2,
    }))
    act(() => { mocks.deviceFrameListener?.(submitFrame("req_pair_1")) })
    await waitFor(() => expect(mocks.sendDeviceApprove).toHaveBeenCalledTimes(1))
    await waitFor(() => expect(view.queryByTestId("desktop-approval-prompt-dialog")).toBeNull())
    expect(mocks.toastSuccess).toHaveBeenCalledWith("Device approved")

    // 2. Silent renewals (missing popSig / transient failure / locked keychain -> invalid; device_revoked -> revoked)
    type RenewCase = {
      id: string
      withPop?: boolean
      mockRes?: unknown
      mockErr?: Error
      expected: "invalid" | "revoked" | "approve"
    }
    const renewCases: RenewCase[] = [
      { id: "ren_1", withPop: false, expected: "invalid" },
      { id: "ren_2_null", withPop: true, mockRes: null, expected: "invalid" },
      { id: "ren_2_locked", withPop: true, mockErr: new Error("[keychain_locked] locked"), expected: "invalid" },
      { id: "ren_2_early", withPop: true, mockErr: new Error("[renew_failed] not in 7d window"), expected: "invalid" },
      { id: "ren_2_revoked", withPop: true, mockErr: new Error("[device_revoked] revoked"), expected: "revoked" },
      { id: "ren_3", withPop: true, mockRes: { cert, minRevocationRev: 2 }, expected: "approve" },
    ]
    for (const c of renewCases) {
      if (c.withPop) {
        if (c.mockErr) mocks.renewDeviceCertOnDesktop.mockRejectedValueOnce(c.mockErr)
        else mocks.renewDeviceCertOnDesktop.mockResolvedValueOnce(c.mockRes)
      }
      await act(async () => {
        mocks.deviceFrameListener?.({
          type: "owner_device:request", requestId: c.id, kind: "renew", deviceLabel: "iPhone", currentCert: cert,
          ...(c.withPop ? { renewPopSig: "E".repeat(86), iat: now, nonce: "N".repeat(20) } : {}),
        })
      })
      await waitFor(() => {
        if (c.expected === "approve") {
          expect(mocks.sendDeviceApprove).toHaveBeenCalledWith(expect.objectContaining({ requestId: c.id }))
        } else {
          expect(mocks.sendDeviceReject).toHaveBeenCalledWith({ requestId: c.id, reason: c.expected })
        }
      })
    }

    // Desktop host tags its WS socket with client.desktop_role once primary/secondary role resolves,
    // and re-syncs client.desktop_role on visibility check even when CRL is fresh
    expect(mocks.wsSend).toHaveBeenCalledWith({
      type: "client.desktop_role", role: "main_computer",
    })
    const roleCountBefore = mocks.wsSend.mock.calls.filter(
      ([f]) => (f as { type?: string })?.type === "client.desktop_role",
    ).length
    const origVisRole = Object.getOwnPropertyDescriptor(document, "visibilityState")
    Object.defineProperty(document, "visibilityState", { configurable: true, value: "visible" })
    try {
      act(() => { document.dispatchEvent(new Event("visibilitychange")) })
    } finally {
      if (origVisRole) Object.defineProperty(document, "visibilityState", origVisRole)
      else Reflect.deleteProperty(document, "visibilityState")
    }
    expect(mocks.wsSend.mock.calls.filter(
      ([f]) => (f as { type?: string })?.type === "client.desktop_role",
    ).length).toBeGreaterThan(roleCountBefore)

    // Colliding pairing request while checkingRole is in-flight on Main Computer rejects immediately
    let resolveRoleCheck: ((v: unknown) => void) | undefined
    mocks.getDesktopOwnerState.mockImplementationOnce(
      () => new Promise((resolve) => { resolveRoleCheck = resolve }),
    )
    act(() => {
      mocks.deviceFrameListener?.({
        type: "owner_device:request", requestId: "req_check_1", kind: "pair", deviceLabel: "Phone A",
      })
    })
    act(() => {
      mocks.deviceFrameListener?.({
        type: "owner_device:request", requestId: "req_check_collide", kind: "pair", deviceLabel: "Phone B",
      })
    })
    expect(mocks.sendDeviceReject).toHaveBeenCalledWith({
      requestId: "req_check_collide", reason: "denied",
    })
    await waitFor(() => expect(resolveRoleCheck).toBeDefined())
    resolveRoleCheck?.(null)
    await new Promise((r) => setTimeout(r, 20))

    // 3. Challenge cancel / send failure / throw
    mocks.startDevicePairingOnDesktop.mockResolvedValueOnce({ status: "cancelled" })
    await act(async () => {
      mocks.deviceFrameListener?.({
        type: "owner_device:request", requestId: "p_cancel", kind: "pair", deviceLabel: "iPad",
      })
    })
    await waitFor(() => expect(mocks.sendDeviceReject).toHaveBeenCalledWith({
      requestId: "p_cancel", reason: "denied",
    }))

    mocks.startDevicePairingOnDesktop.mockResolvedValueOnce({
      status: "started", requestId: "p_nosend", code: "111222", pakeA: "P".repeat(87),
      ownerRootPubKey: primary.pubKey, rootKeyId: primary.keyId,
    })
    mocks.sendDeviceChallenge.mockReturnValueOnce(false)
    await act(async () => {
      mocks.deviceFrameListener?.({
        type: "owner_device:request", requestId: "p_nosend", kind: "pair", deviceLabel: "iPad",
      })
    })
    await waitFor(() => expect(mocks.cancelDeviceChallengeOnDesktop).toHaveBeenCalledWith("p_nosend"))

    mocks.startDevicePairingOnDesktop.mockRejectedValueOnce(new Error("ipc boom"))
    await act(async () => {
      mocks.deviceFrameListener?.({
        type: "owner_device:request", requestId: "p_throw", kind: "pair", deviceLabel: "iPad",
      })
    })
    await waitFor(() => expect(mocks.toastError).toHaveBeenCalled())

    // 4. Submit failures (null, too_many_attempts, throw) and incoming reject
    const startPair = async (id: string) => {
      mocks.startDevicePairingOnDesktop.mockResolvedValueOnce({
        status: "started", requestId: id, code: "333444", pakeA: "P".repeat(87),
        ownerRootPubKey: primary.pubKey, rootKeyId: primary.keyId,
      })
      await act(async () => {
        mocks.deviceFrameListener?.({
          type: "owner_device:request", requestId: id, kind: "pair", deviceLabel: "Phone",
        })
      })
      await waitFor(() =>
        expect(mocks.sendDeviceChallenge).toHaveBeenCalledWith(expect.objectContaining({ requestId: id })),
      )
    }
    const subFailCases: Array<{
      id: string
      setup: () => void
      expected: Record<string, unknown>
    }> = [
      {
        id: "p_sub_null",
        setup: () => mocks.finishDevicePairingOnDesktop.mockResolvedValueOnce(null),
        expected: { requestId: "p_sub_null", reason: "invalid" },
      },
      {
        id: "p_sub_tma",
        setup: () => mocks.finishDevicePairingOnDesktop.mockResolvedValueOnce({
          status: "too_many_attempts", attemptsLeft: 0,
        }),
        expected: { requestId: "p_sub_tma", reason: "too_many_attempts", attemptsLeft: 0 },
      },
      {
        id: "p_sub_err",
        setup: () => mocks.finishDevicePairingOnDesktop.mockRejectedValueOnce(new Error("finish boom")),
        expected: { requestId: "p_sub_err", reason: "invalid" },
      },
    ]
    for (const c of subFailCases) {
      await startPair(c.id)
      c.setup()
      await act(async () => { mocks.deviceFrameListener?.(submitFrame(c.id)) })
      await waitFor(() => expect(mocks.sendDeviceReject).toHaveBeenCalledWith(c.expected))
    }

    await startPair("p_rej")
    await act(async () => {
      mocks.deviceFrameListener?.({ type: "owner_device:reject", requestId: "p_rej", reason: "cancelled" })
    })
    await waitFor(() => expect(mocks.cancelDeviceChallengeOnDesktop).toHaveBeenCalledWith("p_rej"))

    await startPair("p_ui_cancel")
    fireEvent.click(await waitFor(() => view.getByRole("button", { name: "Cancel" })))
    await waitFor(() => expect(mocks.cancelDeviceChallengeOnDesktop).toHaveBeenCalledWith("p_ui_cancel"))

    view.rerender(<QueryClientProvider client={qc}><OwnerDeviceAuthHost viewerId="u-2" /></QueryClientProvider>)
    view.unmount()
  })

  it("V11 Track B P1-1: Web/Mobile checks CRL/root mismatch on reload independent of 7d renew, purging cert", async () => {
    mocks.isDesktopOwnerAuthAvailable.mockReturnValue(false)
    const now = Date.now()
    mocks.getStoredDeviceAuth.mockResolvedValue({
      ownerUserId: "u-1", ownerRootPubKey: other.pubKey, deviceKeyId: "k-web-1", minRevocationRev: 1,
      cert: { ownerUserId: "u-1", expiresAt: now + 13 * 86_400_000, maxLifetimeExp: now + 89 * 86_400_000 },
    })
    mocks.apiFetch.mockResolvedValue({
      inventory: {
        rootKeyId: primary.keyId, rootPubKey: primary.pubKey, primaryDeviceLabel: "Mac #1",
        revocationRev: 2, trustedDevices: [],
      },
      revocationList: null,
    })
    const { view } = renderHost(<OwnerDeviceAuthHost viewerId="u-1" />)
    await waitFor(() => expect(mocks.clearStoredDeviceCert).toHaveBeenCalledWith("u-1"))
    view.unmount()
  })

  it("V15 P0-2: immediately mounts & opens blocking modal on cold /c boot for unpaired Web/Mobile & Secondary Desktop (even pre-WS), and stays silent when unprotected", async () => {
    resetOwnerStubForTest()
    mocks.getStoredDeviceAuth.mockResolvedValue(null)

    mocks.isDesktopOwnerAuthAvailable.mockReturnValue(false)
    mocks.apiFetch.mockResolvedValue({
      inventory: { rootKeyId: primary.keyId, primaryDeviceLabel: "Mac #1", trustedDevices: [] }, revocationList: null,
    })
    const { view: webView } = renderHost(<GatedHost viewerId="u-cold-web" />)
    await waitFor(() => expect(webView.getByTestId("device-verification-blocking-dialog")).toBeDefined())
    webView.unmount()

    clearDesktopOwnerAuthCaches()
    mocks.accessConnected = false
    setActiveOwnerWsSender(null)
    mocks.isDesktopOwnerAuthAvailable.mockReturnValue(true)
    const { server } = await primary.makeSignedInventory("Mac #1", 1)
    mocks.apiFetch.mockResolvedValue(server)
    mocks.getDesktopOwnerState.mockResolvedValue(other.makeDesktopState([], 0))
    const { view: secView } = renderHost(<GatedHost viewerId="u-1" desktop />)
    await waitFor(() => expect(secView.getByTestId("device-verification-blocking-dialog")).toBeDefined())
    const askBtnPreAuth = secView.getByRole("button", { name: "Ask computer" }) as HTMLButtonElement
    expect(askBtnPreAuth.disabled).toBe(true)
    expect(askBtnPreAuth.getAttribute("aria-busy")).toBe("true")
    fireEvent.click(askBtnPreAuth)
    expect(mocks.requestDeviceApproval).not.toHaveBeenCalled()
    expect(mocks.wsSend).not.toHaveBeenCalled()
    expect(secView.queryByText(/Waiting for approval/)).toBeNull()
    secView.unmount()

    clearDesktopOwnerAuthCaches()
    mocks.accessConnected = true
    setActiveOwnerWsSender(mocks.wsSend)
    mocks.isDesktopOwnerAuthAvailable.mockReturnValue(false)
    mocks.apiFetch.mockResolvedValue({ inventory: { revocationRev: 0, trustedDevices: [] }, revocationList: null })
    const { view: unpView } = renderHost(<GatedHost viewerId="u-cold-unprotected" />)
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

    mocks.getStoredDeviceAuth.mockResolvedValue({
      ownerUserId: "u-hyd-ok", ownerRootPubKey: primary.pubKey, deviceKeyId: "k-web-valid", minRevocationRev: 1,
      cert: { ownerUserId: "u-hyd-ok", expiresAt: now + 10 * 86_400_000, maxLifetimeExp: now + 80 * 86_400_000 },
    })
    mocks.apiFetch.mockResolvedValue({
      inventory: {
        rootKeyId: primary.keyId, rootPubKey: primary.pubKey, primaryDeviceLabel: "Mac #1",
        revocationRev: 1, trustedDevices: [],
      },
      revocationList: null,
    })
    const { view: okView } = renderHost(<GatedHost viewerId="u-hyd-ok" />)
    await waitFor(() => expect(okView.getByTestId("host-mounted")).toBeDefined())
    await waitFor(() => expect(mocks.maybeSilentRenewCert).toHaveBeenCalled())
    expect(okView.queryByTestId("device-verification-blocking-dialog")).toBeNull()
    expect(mocks.clearStoredDeviceCert).not.toHaveBeenCalled()
    okView.unmount()

    resetOwnerStubForTest()
    vi.clearAllMocks()
    mocks.accessConnected = true
    setActiveOwnerWsSender(mocks.wsSend)
    mocks.isDesktopOwnerAuthAvailable.mockReturnValue(false)
    mocks.isWebCryptoEd25519Supported.mockResolvedValue(true)
    mocks.getStoredDeviceAuth.mockResolvedValue({
      ownerUserId: "u-hyd-rev", ownerRootPubKey: other.pubKey, deviceKeyId: "k-web-revoked", minRevocationRev: 1,
      cert: { ownerUserId: "u-hyd-rev", expiresAt: now + 10 * 86_400_000, maxLifetimeExp: now + 80 * 86_400_000 },
    })
    mocks.apiFetch.mockResolvedValue({
      inventory: {
        rootKeyId: primary.keyId, rootPubKey: primary.pubKey, primaryDeviceLabel: "Mac #1",
        revocationRev: 2, trustedDevices: [],
      },
      revocationList: null,
    })
    const { view: revView } = renderHost(<GatedHost viewerId="u-hyd-rev" />)
    await waitFor(() => expect(mocks.clearStoredDeviceCert).toHaveBeenCalledWith("u-hyd-rev"))
    await waitFor(() => expect(revView.getByTestId("device-verification-blocking-dialog")).toBeDefined())
    revView.unmount()
  })

  it("skips offline/!onlineAccount fetches, rechecks on online event, and filters cancel telemetry", async () => {
    resetOwnerStubForTest()
    vi.clearAllMocks()
    mocks.accessConnected = true
    mocks.isDesktopOwnerAuthAvailable.mockReturnValue(true)

    // 1. onlineAccount={false} on Desktop skips mount inventory fetch completely
    const { view: offlineAccountView } = renderHost(
      <OwnerDeviceAuthHost viewerId="u-offline-acct" onlineAccount={false} />,
    )
    await new Promise((r) => setTimeout(r, 20))
    expect(mocks.apiFetch).not.toHaveBeenCalled()
    offlineAccountView.unmount()

    // 2. navigator.onLine === false skips check() on mount, then browser "online" event triggers check()
    const origOnLine = Object.getOwnPropertyDescriptor(window.navigator, "onLine")
    Object.defineProperty(window.navigator, "onLine", { configurable: true, value: false })
    try {
      const { view: navOfflineView } = renderHost(<OwnerDeviceAuthHost viewerId="u-nav-off" onlineAccount />)
      await new Promise((r) => setTimeout(r, 20))
      expect(mocks.apiFetch).not.toHaveBeenCalled()

      // 3. fetchOwnerSecurityServer ignores offline network errors without emitting inventory_fetch_failed
      const qcOffline = new QueryClient({ defaultOptions: { queries: { retry: false } } })
      mocks.apiFetch.mockRejectedValueOnce(new TypeError("Failed to fetch"))
      expect(await fetchOwnerSecurityServer(qcOffline, "u-nav-off", { forceFresh: true })).toBeUndefined()
      expect(mocks.trackAnalyticsEvent).not.toHaveBeenCalledWith(
        expect.objectContaining({ name: "owner_security.inventory_error" }),
      )

      // Flipping back online and dispatching window "online" immediately runs the deferred check()
      Object.defineProperty(window.navigator, "onLine", { configurable: true, value: true })
      mocks.apiFetch.mockResolvedValueOnce({
        inventory: { rootKeyId: null, revocationRev: 0, trustedDevices: [] },
        revocationList: null,
      })
      act(() => {
        window.dispatchEvent(new Event("online"))
      })
      await waitFor(() => expect(mocks.apiFetch).toHaveBeenCalledTimes(2))
      await new Promise((r) => setTimeout(r, 20))
      navOfflineView.unmount()
    } finally {
      if (origOnLine) Object.defineProperty(window.navigator, "onLine", origOnLine)
      else Reflect.deleteProperty(window.navigator, "onLine")
    }

    // 4. AbortError & real TanStack CancelledError while online do NOT emit inventory_fetch_failed
    const qcOnline = new QueryClient({ defaultOptions: { queries: { retry: false } } })
    mocks.apiFetch.mockRejectedValueOnce(new DOMException("aborted", "AbortError"))
    expect(await fetchOwnerSecurityServer(qcOnline, "u-abort", { forceFresh: true })).toBeUndefined()
    mocks.apiFetch.mockRejectedValueOnce(new CancelledError())
    expect(await fetchOwnerSecurityServer(qcOnline, "u-cancel", { forceFresh: true })).toBeUndefined()
    expect(mocks.trackAnalyticsEvent).not.toHaveBeenCalledWith(
      expect.objectContaining({ name: "owner_security.inventory_error" }),
    )

    // 5. Real 500 error while online STILL emits inventory_fetch_failed
    mocks.apiFetch.mockRejectedValueOnce(new Error("503 service unavailable"))
    expect(await fetchOwnerSecurityServer(qcOnline, "u-err-503", { forceFresh: true })).toBeUndefined()
    expect(mocks.trackAnalyticsEvent).toHaveBeenCalledWith(
      expect.objectContaining({
        name: "owner_security.inventory_error",
        errorCode: "inventory_fetch_failed",
      }),
    )
  })

  it("P1-3: resolves cold-start desktop role asynchronously on auth-required events", async () => {
    mocks.isDesktopOwnerAuthAvailable.mockReturnValue(true)
    mocks.apiFetch.mockResolvedValue({
      inventory: {
        ownerUserId: "u-cold",
        rootKeyId: primary.keyId,
        rootPubKey: primary.pubKey,
        primaryDeviceLabel: "Main Mac",
        revocationRev: 0,
        trustedDevices: [],
      },
      revocationList: null,
      machines: [],
    })

    // Cold Secondary Desktop (no local root key -> getDesktopOwnerState returns null) opens blocking modal!
    mocks.getDesktopOwnerState.mockResolvedValueOnce(null)
    const { view: secView } = renderHost(
      <OwnerDeviceAuthHost viewerId="u-cold" initialAuthEvent={msgAuthEvent} onlineAccount={false} />,
    )
    await waitFor(() => expect(secView.getByTestId("device-verification-blocking-dialog")).toBeDefined())
    secView.unmount()

    // Cold Main Computer (isPrimary: true) resolves role and does NOT open approval modal
    resetOwnerStubForTest()
    mocks.getDesktopOwnerState.mockResolvedValueOnce({
      ownerUserId: "u-cold-main",
      rootKeyId: primary.keyId,
      rootPubKey: primary.pubKey,
      isPrimary: true,
      revocationRev: 0,
      trustedDevices: [],
    })
    const { view: mainView } = renderHost(
      <OwnerDeviceAuthHost viewerId="u-cold-main" initialAuthEvent={msgAuthEvent} onlineAccount={false} />,
    )
    await waitFor(() => expect(mocks.getDesktopOwnerState).toHaveBeenCalledTimes(2))
    await new Promise((r) => setTimeout(r, 20))
    expect(mainView.queryByTestId("device-verification-blocking-dialog")).toBeNull()
    mainView.unmount()
  })

  it("retries silent cert renewal after desktop_offline cooldown once main computer wakes up", async () => {
    resetOwnerStubForTest()
    vi.clearAllMocks()
    mocks.accessConnected = true
    setActiveOwnerWsSender(mocks.wsSend)
    mocks.isDesktopOwnerAuthAvailable.mockReturnValue(false)
    let fakeNow = 1_760_000_000_000
    const nowSpy = vi.spyOn(Date, "now").mockImplementation(() => fakeNow)
    const origVis = Object.getOwnPropertyDescriptor(document, "visibilityState")
    Object.defineProperty(document, "visibilityState", { configurable: true, value: "visible" })

    try {
      setDeviceCertHint("u-retry-renew", true)
      mocks.getStoredDeviceAuth.mockResolvedValue({
        ownerUserId: "u-retry-renew", ownerRootPubKey: primary.pubKey, deviceKeyId: "k-web-retry",
        minRevocationRev: 1,
        cert: {
          ownerUserId: "u-retry-renew", expiresAt: fakeNow + 2 * 86_400_000,
          maxLifetimeExp: fakeNow + 80 * 86_400_000,
        },
      })
      mocks.apiFetch.mockResolvedValue({
        inventory: {
          rootKeyId: primary.keyId, rootPubKey: primary.pubKey, primaryDeviceLabel: "Mac #1",
          revocationRev: 1, trustedDevices: [],
        },
        revocationList: null,
      })

      // 1st attempt: in-flight dedupe + fails with desktop_offline
      let rejectFirst!: (err: Error) => void
      mocks.maybeSilentRenewCert.mockImplementationOnce(
        () => new Promise((_, reject) => { rejectFirst = reject }),
      )
      const { view } = renderHost(<OwnerDeviceAuthHost viewerId="u-retry-renew" onlineAccount />)
      await waitFor(() => expect(mocks.maybeSilentRenewCert).toHaveBeenCalledTimes(1))

      // Focus while still in-flight does not duplicate renewal request
      act(() => { document.dispatchEvent(new Event("visibilitychange")) })
      await new Promise((r) => setTimeout(r, 20))
      expect(mocks.maybeSilentRenewCert).toHaveBeenCalledTimes(1)

      rejectFirst(new Error("Device request status: desktop_offline"))
      await new Promise((r) => setTimeout(r, 20))

      // Focus within 5-minute cooldown does not spam WS
      fakeNow += 60_000
      act(() => { document.dispatchEvent(new Event("visibilitychange")) })
      await new Promise((r) => setTimeout(r, 20))
      expect(mocks.maybeSilentRenewCert).toHaveBeenCalledTimes(1)

      // After cooldown, main computer wakes up -> retry succeeds
      fakeNow += 5 * 60_000
      mocks.maybeSilentRenewCert.mockResolvedValueOnce({ status: "renewed" as const })
      act(() => { document.dispatchEvent(new Event("visibilitychange")) })
      await waitFor(() => expect(mocks.maybeSilentRenewCert).toHaveBeenCalledTimes(2))
      await new Promise((r) => setTimeout(r, 20))

      // Once renewed, subsequent visibility checks do not re-trigger renewal in this session
      fakeNow += 10 * 60_000
      act(() => { document.dispatchEvent(new Event("visibilitychange")) })
      await new Promise((r) => setTimeout(r, 20))
      expect(mocks.maybeSilentRenewCert).toHaveBeenCalledTimes(2)
      view.unmount()
    } finally {
      nowSpy.mockRestore()
      if (origVis) Object.defineProperty(document, "visibilityState", origVis)
      else Reflect.deleteProperty(document, "visibilityState")
    }
  })

  it("#6 security_changed WS event mounts approval host, clears stale certs, and closes modal on disable", async () => {
    mocks.isDesktopOwnerAuthAvailable.mockReturnValue(false)
    rememberActiveOwnerUserId("u-ws-sec")
    setAccountProtectionEnabled("u-ws-sec", false)
    mocks.apiFetch.mockResolvedValue({
      inventory: {
        ownerUserId: "u-ws-sec",
        rootKeyId: primary.keyId,
        rootPubKey: primary.pubKey,
        primaryDeviceLabel: "Main Mac",
        revocationRev: 0,
        trustedDevices: [],
      },
      revocationList: null,
    })

    // 1. Open Web tab with stale cert from an old root -> security_changed clears cert & mounts blocking dialog
    const now = Date.now()
    mocks.getStoredDeviceAuth.mockResolvedValueOnce({
      deviceId: "dev_old",
      deviceKeyId: "D".repeat(22),
      devicePubKey: "P".repeat(43),
      deviceLabel: "Chrome",
      ownerUserId: "u-ws-sec",
      ownerRootPubKey: other.pubKey,
      minRevocationRev: 0,
      cert: {
        v: 1,
        ownerUserId: "u-ws-sec",
        deviceKeyId: "D".repeat(22),
        devicePubKey: "P".repeat(43),
        deviceLabel: "Chrome",
        allowedScopes: OWNER_ALL_DELEGATABLE_SCOPES,
        issuedAt: now - 1000,
        expiresAt: now + 86_400_000,
        enrolledAt: now - 1000,
        maxLifetimeExp: now + 10 * 86_400_000,
        issuerKeyId: other.keyId,
        issuerSig: "S".repeat(86),
      },
    })

    function GateAndHost({ viewerId }: { viewerId: string }) {
      const gate = useOwnerAuthHostGate(viewerId, false, true)
      return gate.shouldMount
        ? <OwnerDeviceAuthHost viewerId={viewerId} initialAuthEvent={gate.initialAuthEvent} />
        : <div data-testid="gate-unmounted" />
    }

    const { view } = renderHost(<GateAndHost viewerId="u-ws-sec" />)
    expect(view.getByTestId("gate-unmounted")).toBeDefined()

    act(() => {
      dispatchIncomingOwnerSecurityChangedFrame({
        type: "community:owner.security_changed",
        rootKeyId: primary.keyId,
        protectionEnabled: true,
        updatedAt: now,
      })
    })
    await waitFor(() => expect(mocks.clearStoredDeviceCert).toHaveBeenCalledWith("u-ws-sec"))
    await waitFor(() => expect(view.getByTestId("device-verification-blocking-dialog")).toBeDefined())
    expect(getAccountProtectionEnabled("u-ws-sec")).toBe(true)

    // 2. Receiving protectionEnabled: false closes the blocking modal cleanly
    act(() => {
      dispatchIncomingOwnerSecurityChangedFrame({
        type: "community:owner.security_changed",
        rootKeyId: null,
        protectionEnabled: false,
        updatedAt: now + 1000,
      })
    })
    await waitFor(() => expect(view.queryByTestId("device-verification-blocking-dialog")).toBeNull())
    expect(getAccountProtectionEnabled("u-ws-sec")).toBe(false)
    view.unmount()

    // 3. Desktop secondary reacts to security_changed by clearing cached role & stale switchedDesktopFor
    resetOwnerStubForTest()
    mocks.isDesktopOwnerAuthAvailable.mockReturnValue(true)
    rememberActiveOwnerUserId("u-desk-sec")
    mocks.getDesktopOwnerState.mockResolvedValue(null)
    const { desktopState: promotedState } = await primary.makeSignedInventory("This Mac", 1)
    mocks.prepareDesktopPrimarySetup.mockResolvedValueOnce({
      status: "ready",
      keyId: primary.keyId,
      state: { ...promotedState, ownerUserId: "u-desk-sec" },
    })
    mocks.commitPrimaryOnDesktop.mockResolvedValueOnce({ status: "rebound", daemonSynced: true })
    const { view: deskView } = renderHost(
      <OwnerDeviceAuthHost viewerId="u-desk-sec" initialAuthEvent={msgAuthEvent} onlineAccount={false} />,
    )
    await waitFor(() => expect(deskView.getByTestId("device-verification-blocking-dialog")).toBeDefined())
    // Promote this Desktop once (sets ref.current.switchedDesktopFor = "u-desk-sec")
    fireEvent.click(screen.getByRole("button", { name: /lost your main computer/i }))
    fireEvent.click(await waitFor(() => screen.getByRole("button", { name: /make this my main computer/i })))
    await waitFor(() => expect(deskView.queryByTestId("device-verification-blocking-dialog")).toBeNull())
    // P1-2c: another Desktop later replaces it -> security_changed clears stale switchedDesktopFor & reopens modal
    mocks.getDesktopOwnerState.mockResolvedValue(null)
    act(() => {
      dispatchIncomingOwnerSecurityChangedFrame({
        type: "community:owner.security_changed",
        rootKeyId: other.keyId,
        protectionEnabled: true,
        updatedAt: now + 2000,
      })
    })
    await waitFor(() => expect(deskView.getByTestId("device-verification-blocking-dialog")).toBeDefined())
    deskView.unmount()
  })

  it("#10 cross-tab storage & BroadcastChannel sync auto-closes approval dialog in sibling tabs", async () => {
    mocks.isDesktopOwnerAuthAvailable.mockReturnValue(false)
    rememberActiveOwnerUserId("u-xtab")
    mocks.apiFetch.mockResolvedValue({
      inventory: {
        ownerUserId: "u-xtab",
        rootKeyId: primary.keyId,
        rootPubKey: primary.pubKey,
        primaryDeviceLabel: "Main Mac",
        revocationRev: 0,
        trustedDevices: [],
      },
      revocationList: null,
    })

    const bcListeners: Array<(ev: MessageEvent) => void> = []
    class FakeBroadcastChannel {
      name: string
      onmessage: ((ev: MessageEvent) => void) | null = null
      constructor(name: string) {
        this.name = name
        bcListeners.push((ev) => this.onmessage?.(ev))
      }
      close() {}
    }
    vi.stubGlobal("BroadcastChannel", FakeBroadcastChannel)
    try {
      const now = Date.now()
      const validStored = {
        deviceId: "dev_sib",
        deviceKeyId: "D".repeat(22),
        devicePubKey: "P".repeat(43),
        deviceLabel: "Chrome",
        ownerUserId: "u-xtab",
        ownerRootPubKey: primary.pubKey,
        minRevocationRev: 0,
        cert: {
          v: 1,
          ownerUserId: "u-xtab",
          deviceKeyId: "D".repeat(22),
          devicePubKey: "P".repeat(43),
          deviceLabel: "Chrome",
          allowedScopes: OWNER_ALL_DELEGATABLE_SCOPES,
          issuedAt: now - 1000,
          expiresAt: now + 86_400_000,
          enrolledAt: now - 1000,
          maxLifetimeExp: now + 10 * 86_400_000,
          issuerKeyId: primary.keyId,
          issuerSig: "S".repeat(86),
        },
      }

      // Case A: sibling tab writes localStorage hint -> window storage event closes dialog
      const { view: viewA } = renderHost(
        <OwnerDeviceAuthHost viewerId="u-xtab" initialAuthEvent={msgAuthEvent} onlineAccount={false} />,
      )
      await waitFor(() => expect(viewA.getByTestId("device-verification-blocking-dialog")).toBeDefined())
      localStorage.setItem(`${OWNER_DEVICE_CERT_HINT_PREFIX}u-xtab`, "1")
      mocks.getStoredDeviceAuth.mockResolvedValueOnce(validStored)
      act(() => {
        window.dispatchEvent(new StorageEvent("storage", {
          key: `${OWNER_DEVICE_CERT_HINT_PREFIX}u-xtab`,
          newValue: "1",
        }))
      })
      await waitFor(() => expect(viewA.queryByTestId("device-verification-blocking-dialog")).toBeNull())
      viewA.unmount()

      // Case B: sibling tab re-pairs and broadcasts via BroadcastChannel -> closes dialog
      const { view: viewB } = renderHost(
        <OwnerDeviceAuthHost viewerId="u-xtab" initialAuthEvent={msgAuthEvent} onlineAccount={false} />,
      )
      await waitFor(() => expect(viewB.getByTestId("device-verification-blocking-dialog")).toBeDefined())
      mocks.getStoredDeviceAuth.mockResolvedValueOnce(validStored)
      act(() => {
        for (const fn of bcListeners) {
          fn({ data: { type: "cert_updated", ownerUserId: "u-xtab" } } as MessageEvent)
        }
      })
      await waitFor(() => expect(viewB.queryByTestId("device-verification-blocking-dialog")).toBeNull())
      expect(OWNER_DEVICE_AUTH_BROADCAST_CHANNEL).toBe("alook:owner-device-auth")
      viewB.unmount()
    } finally {
      vi.unstubAllGlobals()
    }
  })

  it("syncs inventory on onOwnerTrustedDevicesChanged and triggers Path A secondary bot cert sync on mount & post-pairing", async () => {
    mocks.isDesktopOwnerAuthAvailable.mockReturnValue(true)
    mocks.accessConnected = true
    mocks.syncDesktopInventorySnapshot.mockClear()
    mocks.syncSecondaryDesktopBotCertIfNeeded.mockClear()
    setActiveOwnerWsSender(mocks.wsSend)
    rememberActiveOwnerUserId("u-sec-bot")
    setAccountProtectionEnabled("u-sec-bot", true)

    const secPrimary = await createOwnerKeyFixture("u-sec-bot")
    const secOther = await createOwnerKeyFixture("u-sec-bot")
    const now = Date.now()
    const validSecondaryCert = await secPrimary.issueCert({
      devicePubKey: secOther.pubKey,
      deviceKeyId: secOther.keyId,
      deviceLabel: "Secondary Mac",
      allowedScopes: OWNER_ALL_DELEGATABLE_SCOPES,
      issuedAt: now - 1_000,
      expiresAt: now + 10 * 86_400_000,
      enrolledAt: now - 1_000,
      maxLifetimeExp: now + 80 * 86_400_000,
    })
    mocks.getDesktopOwnerState.mockResolvedValue(secOther.makeDesktopState([], 0, { isPrimary: false }))
    mocks.getStoredDeviceAuth.mockResolvedValue({
      deviceId: "dev_sec_1",
      deviceKeyId: secOther.keyId,
      devicePubKey: secOther.pubKey,
      deviceLabel: "Secondary Mac",
      ownerUserId: "u-sec-bot",
      ownerRootPubKey: secPrimary.pubKey,
      minRevocationRev: 0,
      cert: validSecondaryCert,
    })
    const { server: signedServer } = await secPrimary.makeSignedInventory("Mac Studio", 0, [])
    mocks.apiFetch.mockResolvedValue(signedServer)

    // 1. Paired secondary_desktop triggers syncSecondaryDesktopBotCertIfNeeded on check + catches unexpected errors safely.
    mocks.syncSecondaryDesktopBotCertIfNeeded.mockRejectedValueOnce(new Error("transient bridge err"))
    const { qc, view } = renderHost(<OwnerDeviceAuthHost viewerId="u-sec-bot" />)
    const invSpy = vi.spyOn(qc, "invalidateQueries")
    await waitFor(() => expect(mocks.syncSecondaryDesktopBotCertIfNeeded).toHaveBeenCalledWith("u-sec-bot"))
    await waitFor(() => expect(mocks.trackAnalyticsEvent).toHaveBeenCalledWith(expect.objectContaining({
      name: "owner_security.secondary_bot_sync",
      outcome: "error",
      errorCode: "sync_failed",
    })))

    // 2. onOwnerTrustedDevicesChanged triggers syncDesktopInventorySnapshot + invalidates inventory query.
    mocks.syncDesktopInventorySnapshot.mockClear()
    invSpy.mockClear()
    act(() => { emitOwnerTrustedDevicesChanged() })
    await waitFor(() => expect(mocks.syncDesktopInventorySnapshot).toHaveBeenCalledTimes(1))
    await waitFor(() => expect(invSpy).toHaveBeenCalled())
    view.unmount()

    // 3. Completing manual secondary-desktop pairing triggers syncSecondaryDesktopBotCertIfNeeded immediately.
    mocks.syncSecondaryDesktopBotCertIfNeeded.mockClear()
    mocks.syncSecondaryDesktopBotCertIfNeeded.mockResolvedValue("ok")
    mocks.getStoredDeviceAuth.mockResolvedValue(null)
    setDesktopRole("u-sec-bot", "secondary_desktop")
    let resolveApproval!: (v: unknown) => void
    mocks.requestDeviceApproval.mockImplementationOnce(() => ({
      requestId: "req_sec_pair_1",
      promise: new Promise((r) => { resolveApproval = r }),
      submitCode: vi.fn(async () => undefined),
      cancel: vi.fn(),
    }))
    const { view: view2 } = renderHost(
      <OwnerDeviceAuthHost
        viewerId="u-sec-bot"
        initialAuthEvent={{ kind: "message", scope: "message:send", pathname: "/c/test" }}
        onlineAccount={false}
      />,
    )
    const dialog = await waitFor(() => view2.getByTestId("device-verification-blocking-dialog"))
    const buttons = Array.from(dialog.querySelectorAll("button"))
    const sendBtn = buttons.find((b) => !b.disabled)
    expect(sendBtn).toBeDefined()
    fireEvent.click(sendBtn!)
    await waitFor(() => expect(mocks.requestDeviceApproval).toHaveBeenCalledTimes(1))
    act(() => {
      resolveApproval({
        cert: validSecondaryCert,
        ownerRootPubKey: secPrimary.pubKey,
        minRevocationRev: 0,
      })
    })
    await waitFor(() => expect(mocks.syncSecondaryDesktopBotCertIfNeeded).toHaveBeenCalledWith("u-sec-bot"))
    view2.unmount()
  })

  it("P1-2: parses structured TauriCommandError device_revoked during silent renewal and sends revoked reject", async () => {
    mocks.isDesktopOwnerAuthAvailable.mockReturnValue(true)
    mocks.accessConnected = true
    mocks.sendDeviceReject.mockClear()
    mocks.trackAnalyticsEvent.mockClear()
    rememberActiveOwnerUserId("u-1")
    setDesktopRole("u-1", "main_computer")

    const { desktopState, server } = await primary.makeSignedInventory("Main Mac", 1, [])
    mocks.getDesktopOwnerState.mockResolvedValue(desktopState)
    mocks.apiFetch.mockResolvedValue(server)
    mocks.renewDeviceCertOnDesktop.mockRejectedValueOnce({
      code: "device_revoked",
      message: "[device_revoked] device key has been revoked",
    })

    const now = Date.now()
    const revokedCert = await primary.issueCert({
      devicePubKey: other.pubKey,
      deviceKeyId: other.keyId,
      deviceLabel: "Revoked Box",
      allowedScopes: ["bot:message"],
      issuedAt: now - 10 * 86_400_000,
      expiresAt: now + 2 * 86_400_000,
    })

    const { view } = renderHost(<OwnerDeviceAuthHost viewerId="u-1" onlineAccount={false} />)
    await waitFor(() => expect(mocks.deviceFrameListener).not.toBeNull())
    act(() => {
      mocks.deviceFrameListener?.({
        type: "owner_device:request",
        requestId: "bren_revoked_ipc_1",
        kind: "renew",
        devicePubKey: other.pubKey,
        deviceKeyId: other.keyId,
        deviceLabel: "Revoked Box",
        currentCert: revokedCert,
        renewPopSig: "R".repeat(86),
        iat: now,
        nonce: "nonce_revoked_ipc_1234",
      })
    })
    await waitFor(() => expect(mocks.sendDeviceReject).toHaveBeenCalledWith({
      requestId: "bren_revoked_ipc_1",
      reason: "revoked",
    }))
    expect(mocks.trackAnalyticsEvent).toHaveBeenCalledWith(expect.objectContaining({
      name: "owner_security.silent_renew",
      outcome: "error",
      errorCode: "device_revoked",
    }))
    view.unmount()
  })
})
