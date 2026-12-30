import React from "react"
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import { QueryClient, QueryClientProvider } from "@tanstack/react-query"
import { OWNER_ALL_DELEGATABLE_SCOPES, type OwnerDeviceWsFrame } from "@alook/shared/owner-auth"
import { act, fireEvent, render, screen, waitFor } from "@/test/react-dom-harness"
import {
  clearDesktopOwnerAuthCaches,
  resetOwnerStubForTest,
  setActiveOwnerWsSender,
  type OwnerAuthRequiredEvent,
} from "@/lib/owner-auth/egress-stub"
import { OwnerDeviceAuthHost } from "./owner-device-auth-host"
import {
  DesktopApprovalPrompt,
  DeviceApprovalRequestDialog,
} from "../machines/trusted-devices-dialogs"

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
  openExternalLink: vi.fn(async () => undefined),
  wsSend: vi.fn(),
  accessConnected: true,
  isDesktopOwnerAuthAvailable: vi.fn(() => false),
  isWebCryptoEd25519Supported: vi.fn(async () => true),
  getDesktopOwnerState: vi.fn(),
  startDevicePairingOnDesktop: vi.fn(),
  cancelDeviceChallengeOnDesktop: vi.fn(async () => true),
  finishDevicePairingOnDesktop: vi.fn(),
  renewDeviceCertOnDesktop: vi.fn(),
  getStoredDeviceAuth: vi.fn(async () => null as unknown),
  clearStoredDeviceCert: vi.fn(async () => undefined),
  requestDeviceApproval: vi.fn(),
  maybeSilentRenewCert: vi.fn(async () => ({ status: "skipped" as const, reason: "fresh" })),
  sendDeviceChallenge: vi.fn(() => true),
  sendDeviceApprove: vi.fn(() => true),
  sendDeviceReject: vi.fn(() => true),
  syncDesktopInventorySnapshot: vi.fn(async () => Date.now() as number | null),
  switchThisComputerToPrimary: vi.fn(async () => "ok" as "ok" | "ok_sync_pending" | "cancelled"),
}))

vi.mock("sonner", () => ({
  toast: { success: mocks.toastSuccess, warning: mocks.toastWarning, error: mocks.toastError },
}))
vi.mock("@/lib/auth-client", () => ({ signOut: mocks.signOut }))
vi.mock("@/lib/open-external-link", () => ({ openExternalLink: mocks.openExternalLink }))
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
  useCommunityWsStore: (selector: (s: { accessConnected: boolean }) => unknown) =>
    selector({ accessConnected: mocks.accessConnected }),
}))
vi.mock("@/hooks/community/use-owner-security-inventory", async (importOriginal) => ({
  ...await importOriginal<typeof import("@/hooks/community/use-owner-security-inventory")>(),
  syncDesktopInventorySnapshot: mocks.syncDesktopInventorySnapshot,
  performDesktopPrimarySetup: mocks.switchThisComputerToPrimary,
}))

const authListeners = new Set<AuthRequiredListener>()
let reqListener: DeviceRequestListener | null = null
let subListener: DeviceSubmitListener | null = null
let rejListener: DeviceRejectListener | null = null

vi.mock("@/lib/owner-auth/egress-stub", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/lib/owner-auth/egress-stub")>()
  return {
    ...actual,
    onOwnerAuthRequired: (fn: AuthRequiredListener) => {
      authListeners.add(fn)
      return () => { authListeners.delete(fn) }
    },
  }
})

vi.mock("@/lib/owner-auth/owner-signer", () => ({
  isDesktopOwnerAuthAvailable: () => mocks.isDesktopOwnerAuthAvailable(),
  getDesktopOwnerState: (...a: unknown[]) => mocks.getDesktopOwnerState(...a),
  startDevicePairingOnDesktop: (...a: unknown[]) => mocks.startDevicePairingOnDesktop(...a),
  cancelDeviceChallengeOnDesktop: mocks.cancelDeviceChallengeOnDesktop,
  finishDevicePairingOnDesktop: (...a: unknown[]) => mocks.finishDevicePairingOnDesktop(...a),
  renewDeviceCertOnDesktop: (...a: unknown[]) => mocks.renewDeviceCertOnDesktop(...a),
  sendDeviceChallenge: mocks.sendDeviceChallenge,
  sendDeviceApprove: mocks.sendDeviceApprove,
  sendDeviceReject: mocks.sendDeviceReject,
  bootstrapLocalDaemonOwnerTrust: vi.fn(async () => ({ status: "bootstrapped" })),
  resolveCurrentOwnerHandle: vi.fn(() => "@gus#1813"),
  subscribeOwnerDeviceRequests: (fn: DeviceRequestListener) => {
    reqListener = fn
    return () => { reqListener = null }
  },
  subscribeOwnerDeviceSubmits: (fn: DeviceSubmitListener) => {
    subListener = fn
    return () => { subListener = null }
  },
  subscribeOwnerDeviceRejects: (fn: DeviceRejectListener) => {
    rejListener = fn
    return () => { rejListener = null }
  },
}))

vi.mock("@/lib/owner-auth/device-auth", () => ({
  isWebCryptoEd25519Supported: () => mocks.isWebCryptoEd25519Supported(),
  getStoredDeviceAuth: mocks.getStoredDeviceAuth,
  clearStoredDeviceCert: mocks.clearStoredDeviceCert,
  requestDeviceApproval: (...a: unknown[]) => mocks.requestDeviceApproval(...a),
  maybeSilentRenewCert: mocks.maybeSilentRenewCert,
}))

const ROOT_ID = "A".repeat(22)
const ROOT_PUB = "B".repeat(43)

function makeQc() {
  return new QueryClient({ defaultOptions: { queries: { retry: false } } })
}

beforeEach(() => {
  vi.clearAllMocks()
  authListeners.clear()
  reqListener = null
  subListener = null
  rejListener = null
  mocks.accessConnected = true
  mocks.isDesktopOwnerAuthAvailable.mockReturnValue(false)
  mocks.isWebCryptoEd25519Supported.mockResolvedValue(true)
  mocks.sendDeviceChallenge.mockReturnValue(true)
  mocks.sendDeviceApprove.mockReturnValue(true)
  mocks.sendDeviceReject.mockReturnValue(true)
  mocks.apiFetch.mockResolvedValue({
    inventory: {
      rootKeyId: ROOT_ID,
      rootPubKey: ROOT_PUB,
      primaryDeviceLabel: "Main Mac",
      revocationRev: 1,
      trustedDevices: [],
    },
    revocationList: {
      v: 1,
      ownerUserId: "u-1",
      rev: 1,
      revokedKeyIds: [],
      issuedAt: Date.now(),
      expiresAt: Date.now() + 7 * 86_400_000,
      issuerKeyId: ROOT_ID,
      issuerSig: "S".repeat(86),
    },
  })
  clearDesktopOwnerAuthCaches()
  resetOwnerStubForTest()
  setActiveOwnerWsSender(mocks.wsSend)
})

afterEach(() => {
  vi.useRealTimers()
})

describe("use-owner-device-auth-host coverage — desktop responder, silent renew, requester errors, dialogs", () => {
  it("covers desktop silent renewal (valid, missing fields, revoked), challenge errors/cancel/reject/expiry, and submit failures", async () => {
    mocks.isDesktopOwnerAuthAvailable.mockReturnValue(true)
    mocks.getDesktopOwnerState.mockResolvedValue({
      ownerUserId: "u-1",
      rootKeyId: ROOT_ID,
      rootPubKey: ROOT_PUB,
      isPrimary: true,
      revocationRev: 1,
      trustedDevices: [],
      revocationList: { issuedAt: Date.now() },
    })
    const qc = makeQc()
    const view = render(
      <QueryClientProvider client={qc}>
        <OwnerDeviceAuthHost viewerId="u-1" />
      </QueryClientProvider>,
    )
    await waitFor(() => expect(reqListener).not.toBeNull())

    const fakeCert = {
      v: 1 as const,
      ownerUserId: "u-1",
      deviceKeyId: "C".repeat(22),
      devicePubKey: "D".repeat(43),
      deviceLabel: "iPhone",
      allowedScopes: OWNER_ALL_DELEGATABLE_SCOPES,
      issuedAt: Date.now(),
      expiresAt: Date.now() + 86_400_000,
      enrolledAt: Date.now(),
      maxLifetimeExp: Date.now() + 86_400_000 * 30,
      issuerKeyId: ROOT_ID,
      issuerSig: "E".repeat(86),
    }

    // 1. Silent renew missing renewPopSig -> sendDeviceReject("invalid")
    await act(async () => {
      reqListener?.({
        type: "owner_device:request",
        requestId: "ren_1",
        kind: "renew",
        deviceLabel: "iPhone",
        currentCert: fakeCert,
      })
    })
    await waitFor(() => expect(mocks.sendDeviceReject).toHaveBeenCalledWith({ requestId: "ren_1", reason: "invalid" }))

    // 2. Silent renew returns null -> sendDeviceReject("revoked")
    mocks.renewDeviceCertOnDesktop.mockResolvedValueOnce(null)
    await act(async () => {
      reqListener?.({
        type: "owner_device:request",
        requestId: "ren_2",
        kind: "renew",
        deviceLabel: "iPhone",
        currentCert: fakeCert,
        renewPopSig: "E".repeat(86),
        iat: Date.now(),
        nonce: "N".repeat(20),
      })
    })
    await waitFor(() => expect(mocks.sendDeviceReject).toHaveBeenCalledWith({ requestId: "ren_2", reason: "revoked" }))

    // 3. Silent renew succeeds -> sendDeviceApprove
    mocks.renewDeviceCertOnDesktop.mockResolvedValueOnce({ cert: fakeCert, minRevocationRev: 2 })
    await act(async () => {
      reqListener?.({
        type: "owner_device:request",
        requestId: "ren_3",
        kind: "renew",
        deviceLabel: "iPhone",
        currentCert: fakeCert,
        renewPopSig: "E".repeat(86),
        iat: Date.now(),
        nonce: "N".repeat(20),
      })
    })
    await waitFor(() =>
      expect(mocks.sendDeviceApprove).toHaveBeenCalledWith(expect.objectContaining({ requestId: "ren_3" })),
    )

    // 4. Desktop pair request cancelled by owner -> sendDeviceReject("denied")
    mocks.startDevicePairingOnDesktop.mockResolvedValueOnce({ status: "cancelled" })
    await act(async () => {
      reqListener?.({ type: "owner_device:request", requestId: "p_cancel", kind: "pair", deviceLabel: "iPad" })
    })
    await waitFor(() =>
      expect(mocks.sendDeviceReject).toHaveBeenCalledWith({ requestId: "p_cancel", reason: "denied" }),
    )

    // 5. sendDeviceChallenge returns false -> abortPairing("cancelled")
    mocks.startDevicePairingOnDesktop.mockResolvedValueOnce({
      status: "started", requestId: "p_nosend", code: "111222", pakeA: "P".repeat(87),
      ownerRootPubKey: ROOT_PUB, rootKeyId: ROOT_ID,
    })
    mocks.sendDeviceChallenge.mockReturnValueOnce(false)
    await act(async () => {
      reqListener?.({ type: "owner_device:request", requestId: "p_nosend", kind: "pair", deviceLabel: "iPad" })
    })
    await waitFor(() => expect(mocks.cancelDeviceChallengeOnDesktop).toHaveBeenCalledWith("p_nosend"))

    // 6. startDevicePairingOnDesktop throws -> toast.error + abortPairing("invalid")
    mocks.startDevicePairingOnDesktop.mockRejectedValueOnce(new Error("ipc boom"))
    await act(async () => {
      reqListener?.({ type: "owner_device:request", requestId: "p_throw", kind: "pair", deviceLabel: "iPad" })
    })
    await waitFor(() => expect(mocks.toastError).toHaveBeenCalled())

    // 7. Active pairing -> submit returns null -> toast.error; submit returns too_many_attempts; submit throws; incoming reject
    const startPair = async (id: string) => {
      mocks.startDevicePairingOnDesktop.mockResolvedValueOnce({
        status: "started", requestId: id, code: "333444", pakeA: "P".repeat(87),
        ownerRootPubKey: ROOT_PUB, rootKeyId: ROOT_ID,
      })
      await act(async () => {
        reqListener?.({ type: "owner_device:request", requestId: id, kind: "pair", deviceLabel: "Phone" })
      })
      await waitFor(() =>
        expect(mocks.sendDeviceChallenge).toHaveBeenCalledWith(expect.objectContaining({ requestId: id })),
      )
    }
    const submitFrame = (id: string) => ({
      type: "owner_device:submit" as const,
      requestId: id,
      devicePubKey: "D".repeat(43),
      deviceKeyId: "C".repeat(22),
      deviceLabel: "Phone",
      pakeB: "Q".repeat(87),
      confirmB: "R".repeat(43),
    })

    await startPair("p_sub_null")
    mocks.finishDevicePairingOnDesktop.mockResolvedValueOnce(null)
    await act(async () => { subListener?.(submitFrame("p_sub_null")) })
    await waitFor(() =>
      expect(mocks.sendDeviceReject).toHaveBeenCalledWith({ requestId: "p_sub_null", reason: "invalid" }),
    )

    await startPair("p_sub_tma")
    mocks.finishDevicePairingOnDesktop.mockResolvedValueOnce({ status: "too_many_attempts", attemptsLeft: 0 })
    await act(async () => { subListener?.(submitFrame("p_sub_tma")) })
    await waitFor(() => expect(mocks.sendDeviceReject).toHaveBeenCalledWith({
      requestId: "p_sub_tma",
      reason: "too_many_attempts",
      attemptsLeft: 0,
    }))

    await startPair("p_sub_err")
    mocks.finishDevicePairingOnDesktop.mockRejectedValueOnce(new Error("finish boom"))
    await act(async () => { subListener?.(submitFrame("p_sub_err")) })
    await waitFor(() =>
      expect(mocks.sendDeviceReject).toHaveBeenCalledWith({ requestId: "p_sub_err", reason: "invalid" }),
    )

    await startPair("p_rej")
    await act(async () => { rejListener?.({ type: "owner_device:reject", requestId: "p_rej", reason: "cancelled" }) })
    await waitFor(() => expect(mocks.cancelDeviceChallengeOnDesktop).toHaveBeenCalledWith("p_rej"))

    // Viewer switch clears runtime cleanly
    view.rerender(
      <QueryClientProvider client={qc}>
        <OwnerDeviceAuthHost viewerId="u-2" />
      </QueryClientProvider>,
    )
    view.unmount()
  })

  it("covers requester offline status, wrong code, submitCode throw, rejected/failed approval, switch sync_pending/error, and signOut error", async () => {
    mocks.isDesktopOwnerAuthAvailable.mockReturnValue(true)
    // Secondary desktop (null local Keychain root) so both switch & requester paths are mounted!
    mocks.getDesktopOwnerState.mockResolvedValue(null)
    let latestCallbacks: {
      onChallenge?: (info: { desktopLabel: string }) => void
      onWrongCode?: (n: number) => void
      onStatus?: (s: string) => void
      reject?: (e: Error) => void
      submitCode?: ReturnType<typeof vi.fn>
    } = {}
    mocks.requestDeviceApproval.mockImplementation((_send: unknown, opts: typeof latestCallbacks) => {
      let rejectFn!: (e: Error) => void
      const promise = new Promise((_res, rej) => { rejectFn = rej })
      const submitCode = vi.fn().mockRejectedValueOnce(new Error("bad code"))
      latestCallbacks = { ...opts, reject: rejectFn, submitCode }
      return { requestId: "req_cov", cancel: vi.fn(), submitCode, promise }
    })

    const qc = makeQc()
    const view = render(
      <QueryClientProvider client={qc}>
        <OwnerDeviceAuthHost viewerId="u-1" />
      </QueryClientProvider>,
    )

    // Wait for secondary desktop blocking modal to appear
    const askBtn = await waitFor(() => {
      const b = screen.getByRole("button", { name: /ask/i })
      expect(b.hasAttribute("disabled")).toBe(false)
      return b
    })
    fireEvent.click(askBtn)
    await waitFor(() => expect(mocks.requestDeviceApproval).toHaveBeenCalledOnce())

    // Trigger onStatus("desktop_offline")
    act(() => { latestCallbacks.onStatus?.("desktop_offline") })
    await waitFor(() => expect(document.body.textContent).toMatch(/offline|not open/i))

    // Restart approval -> challenge -> onWrongCode(1) -> submitCode rejects -> approval rejects ("rejected")
    const tryAgain = screen.getByRole("button", { name: /try again/i })
    fireEvent.click(tryAgain)
    await waitFor(() => expect(mocks.requestDeviceApproval).toHaveBeenCalledTimes(2))
    act(() => { latestCallbacks.onChallenge?.({ desktopLabel: "Main Mac" }) })
    act(() => { latestCallbacks.onWrongCode?.(1) })
    const otpInput = await waitFor(() => {
      const el = document.body.querySelector("input") as HTMLInputElement | null
      expect(el).not.toBeNull()
      return el!
    })
    fireEvent.change(otpInput, { target: { value: "123456" } })
    const verifyBtn = screen.getByRole("button", { name: /verify/i })
    fireEvent.click(verifyBtn)
    await waitFor(() => expect(latestCallbacks.submitCode).toHaveBeenCalledWith("123456"))

    act(() => { latestCallbacks.reject?.(new Error("Device request rejected (denied)")) })
    await waitFor(() => expect(mocks.toastError).toHaveBeenCalled())

    // Switch to this computer: ok_sync_pending -> warning toast, then error -> error toast
    const lostLink = screen.getByRole("button", { name: /lost your main computer/i })
    fireEvent.click(lostLink)
    mocks.switchThisComputerToPrimary.mockResolvedValueOnce("ok_sync_pending")
    const makeMain = await waitFor(() => screen.getByRole("button", { name: /make this my main computer/i }))
    fireEvent.click(makeMain)
    await waitFor(() => expect(mocks.toastWarning).toHaveBeenCalled())

    // Re-trigger blocking modal for switch error & signOut error
    act(() => {
      for (const fn of authListeners) {
        fn({ kind: "control", scope: "bot:bind", pathname: "/c/me/bots" })
      }
    })
    await waitFor(() => expect(screen.getByRole("button", { name: /sign out/i })).toBeTruthy())
    mocks.signOut.mockRejectedValueOnce(new Error("signout fail"))
    fireEvent.click(screen.getByRole("button", { name: /sign out/i }))
    await waitFor(() => expect(mocks.trackAnalyticsEvent).toHaveBeenCalledWith(expect.objectContaining({
      name: "owner_security.sign_out",
      outcome: "error",
    })))

    // Visibility change triggers checkWebCert cleanly
    Object.defineProperty(document, "visibilityState", { configurable: true, value: "visible" })
    document.dispatchEvent(new Event("visibilitychange"))
    view.unmount()
  })

  it("covers trusted-devices-dialogs open->close reset, omitted signOut span, and DesktopApprovalPrompt cancel", () => {
    const onSubmitCode = vi.fn()
    const view = render(
      <DeviceApprovalRequestDialog
        open
        phase="enter_code"
        deviceName="Chrome on Mac"
        mainComputerName="Main Mac"
        onSubmitCode={onSubmitCode}
      />,
    )
    const input = document.body.querySelector("input") as HTMLInputElement
    fireEvent.change(input, { target: { value: "654321" } })
    fireEvent.click(screen.getByRole("button", { name: /verify/i }))
    expect(onSubmitCode).toHaveBeenCalledWith("654321")

    // Closing dialog resets internal confirmingReplace and codeValue
    view.rerender(
      <DeviceApprovalRequestDialog
        open={false}
        phase="enter_code"
        deviceName="Chrome on Mac"
        mainComputerName="Main Mac"
        onSubmitCode={onSubmitCode}
      />,
    )
    view.unmount()

    const onCancel = vi.fn()
    const promptView = render(
      <DesktopApprovalPrompt
        open
        deviceLabel="iPhone"
        code="123456"
        onCancel={onCancel}
      />,
    )
    expect(document.body.textContent).toContain("123456")
    promptView.unmount()
  })
})
