import React from "react"
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import { QueryClient, QueryClientProvider } from "@tanstack/react-query"
import {
  OWNER_ALL_DELEGATABLE_SCOPES,
  OWNER_AUTH_CTRL_DOMAIN,
  buildOwnerSigningInput,
  bytesToBase64Url,
  computeOwnerKeyId,
  computeOwnerPayloadHash,
  type OwnerAuthEnvelope,
} from "@alook/shared/owner-auth"
import { act, fireEvent, render, waitFor } from "@/test/react-dom-harness"
import {
  clearDesktopOwnerAuthCaches,
  resetOwnerStubForTest,
} from "@/lib/owner-auth/egress-stub"
import type { DesktopOwnerStateSnapshot } from "@/lib/owner-auth/owner-signer"
import {
  detectDeviceLabel,
  fetchOwnerSecurityServer,
  getCachedOwnerSecurityServer,
  refreshDesktopPrimaryAndCrl,
  syncDesktopInventorySnapshot,
  useOwnerSecurityInventory,
} from "@/hooks/community/use-owner-security-inventory"
import { buildPairCommand } from "./pair-machine-sheet"

const mocks = vi.hoisted(() => ({
  apiFetch: vi.fn(),
  trackAnalyticsEvent: vi.fn(),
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
  bootstrapLocalDaemonOwnerTrust: vi.fn(async () => ({ status: "bootstrapped" })),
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
vi.mock("@/stores/community/ws", () => ({
  useCommunityWsStore: (selector: (s: { profileViewerId: string | null }) => unknown) =>
    selector({ profileViewerId: mocks.profileViewerId }),
}))
vi.mock("@/lib/owner-auth/owner-signer", () => ({
  isDesktopOwnerAuthAvailable: () => mocks.desktopAvailable,
  getDesktopOwnerState: (...a: unknown[]) => mocks.getDesktopOwnerState(...a),
  revokeDeviceOnDesktop: (...a: unknown[]) => mocks.revokeDeviceOnDesktop(...a),
  prepareEnableProtectionOnDesktop: (...a: unknown[]) => mocks.prepareEnableProtectionOnDesktop(...a),
  prepareRebindPrimaryOnDesktop: (...a: unknown[]) => mocks.prepareRebindPrimaryOnDesktop(...a),
  commitPrimaryOnDesktop: (...a: unknown[]) => mocks.commitPrimaryOnDesktop(...a),
  bootstrapLocalDaemonOwnerTrust: mocks.bootstrapLocalDaemonOwnerTrust,
  resolveCurrentOwnerHandle: () => "@gus#1813",
}))
vi.mock("@/lib/owner-auth/device-auth", () => ({
  getStoredDeviceAuth: (...a: unknown[]) => mocks.getStoredDeviceAuth(...a),
  clearStoredDeviceCert: mocks.clearStoredDeviceCert,
}))

const origUA = navigator.userAgent
function setUA(ua: string) {
  Object.defineProperty(navigator, "userAgent", { configurable: true, value: ua })
}

async function makeSignedInventory(
  ownerUserId: string,
  primaryDeviceLabel: string,
  revocationRev = 1,
  trustedDevices: DesktopOwnerStateSnapshot["trustedDevices"] = [],
) {
  const kp = await crypto.subtle.generateKey("Ed25519", true, ["sign", "verify"]) as CryptoKeyPair
  const rawPub = new Uint8Array(await crypto.subtle.exportKey("raw", kp.publicKey))
  const pubKey = bytesToBase64Url(rawPub)
  const keyId = await computeOwnerKeyId(rawPub)
  const now = Date.now()
  const invDevices = trustedDevices.map((d) => ({
    deviceKeyId: d.deviceKeyId,
    deviceLabel: d.deviceLabel,
    approvedAt: d.approvedAt,
    lastActiveAt: d.lastActiveAt,
    expiresAt: d.expiresAt,
    allowedScopes: d.allowedScopes,
  }))
  const payload = {
    type: "owner:inventory",
    ownerUserId,
    primaryDeviceLabel,
    trustedDevices: invDevices,
  }
  const payloadHash = await computeOwnerPayloadHash(payload)
  const nonce = "N".repeat(20)
  const signingInput = buildOwnerSigningInput(OWNER_AUTH_CTRL_DOMAIN, {
    v: 1,
    ownerUserId,
    scope: "owner:inventory",
    keyId,
    iat: now,
    exp: now + 60_000,
    nonce,
    payloadHash,
    minRevocationRev: revocationRev,
  })
  const sigBytes = new Uint8Array(
    await crypto.subtle.sign("Ed25519", kp.privateKey, new TextEncoder().encode(signingInput)),
  )
  const ownerAuth: OwnerAuthEnvelope = {
    v: 1,
    alg: "ed25519",
    keyId,
    pubKey,
    ownerUserId,
    scope: "owner:inventory",
    nonce,
    iat: now,
    exp: now + 60_000,
    payloadHash,
    minRevocationRev: revocationRev,
    sig: bytesToBase64Url(sigBytes),
  }
  const desktopState: DesktopOwnerStateSnapshot = {
    ownerUserId,
    rootKeyId: keyId,
    rootPubKey: pubKey,
    revocationRev,
    isPrimary: true,
    trustedDevices,
    revocationList: {
      v: 1,
      ownerUserId,
      rev: revocationRev,
      revokedKeyIds: [],
      issuedAt: now,
      expiresAt: now + 7 * 86_400_000,
      issuerKeyId: keyId,
      issuerSig: "S".repeat(86),
    },
    signedInventory: ownerAuth,
  }
  const server = {
    inventory: {
      rootKeyId: keyId,
      rootPubKey: pubKey,
      primaryDeviceLabel,
      revocationRev,
      trustedDevices: invDevices,
      ownerAuth,
    },
    revocationList: desktopState.revocationList,
  }
  return { keyId, pubKey, desktopState, server }
}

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

describe("use-owner-security-inventory & pair-machine-sheet coverage", () => {
  it("covers detectDeviceLabel browsers, fetchOwnerSecurityServer failure, cached lookup, refreshDesktopPrimaryAndCrl, and buildPairCommand", async () => {
    setUA("Mozilla/5.0 (Macintosh; Intel Mac OS X) Edg/120.0")
    expect(detectDeviceLabel()).toContain("Edge")
    setUA("Mozilla/5.0 (Windows NT 10.0) Firefox/121.0")
    expect(detectDeviceLabel()).toContain("Firefox")
    setUA("Mozilla/5.0 (Linux) Chrome/121.0")
    expect(detectDeviceLabel()).toContain("Chrome")
    setUA("Mozilla/5.0 (Macintosh) Version/17 Safari/605.1")
    expect(detectDeviceLabel()).toContain("Safari")

    // buildPairCommand with ownerPubKey + valid ownerHandle
    const cmd = buildPairCommand("code_1", undefined, undefined, {
      ownerPubKey: "P".repeat(43),
      ownerHandle: "@gus#1813",
    })
    expect(cmd).toContain(`--owner-pubkey ${"P".repeat(43)}`)
    expect(cmd).toContain("--owner-handle gus#1813")

    // fetchOwnerSecurityServer failure -> tracks error & returns undefined
    const qc = new QueryClient({ defaultOptions: { queries: { retry: false } } })
    mocks.apiFetch.mockRejectedValueOnce(new Error("net err"))
    expect(await fetchOwnerSecurityServer(qc, "u-1")).toBeUndefined()
    expect(getCachedOwnerSecurityServer(qc, "u-1")).toBeUndefined()

    // syncDesktopInventorySnapshot when getDesktopOwnerState rejects -> returns null
    mocks.desktopAvailable = true
    mocks.getDesktopOwnerState.mockRejectedValueOnce(new Error("keychain locked"))
    expect(await syncDesktopInventorySnapshot("My Mac")).toBeNull()

    // refreshDesktopPrimaryAndCrl: state failure, secondary desktop clears stale cert, primary sync fail
    const { desktopState, server } = await makeSignedInventory("u-1", "Main Mac", 2)
    mocks.apiFetch.mockResolvedValue(server)
    const onSecondary = vi.fn()
    mocks.getDesktopOwnerState.mockRejectedValueOnce(new Error("state err"))
    expect(await refreshDesktopPrimaryAndCrl(
      qc,
      () => true,
      onSecondary,
      syncDesktopInventorySnapshot,
      "u-1",
      { forceFresh: true },
    )).toBeNull()

    // Non-primary desktop with stale local cert clears cert
    mocks.getDesktopOwnerState.mockResolvedValueOnce({ ...desktopState, isPrimary: false, rootKeyId: "Z".repeat(22) })
    mocks.getStoredDeviceAuth.mockResolvedValueOnce({
      ownerUserId: "u-1",
      deviceKeyId: "D".repeat(22),
      ownerRootPubKey: "X".repeat(43),
      cert: { issuerKeyId: "Z".repeat(22), expiresAt: Date.now() + 1000, maxLifetimeExp: Date.now() + 1000 },
    })
    expect(await refreshDesktopPrimaryAndCrl(
      qc,
      () => true,
      onSecondary,
      syncDesktopInventorySnapshot,
      "u-1",
    )).toBeNull()
    expect(mocks.clearStoredDeviceCert).toHaveBeenCalled()

    // Primary desktop when inventory needs refresh (higher rev) and PUT fails -> returns null
    mocks.getDesktopOwnerState.mockResolvedValueOnce({ ...desktopState, revocationRev: 5 })
    mocks.apiFetch.mockImplementationOnce(async (_url: string, init?: { method?: string }) => {
      if (init?.method === "PUT") throw new Error("put 500")
      return server
    })
    expect(await refreshDesktopPrimaryAndCrl(
      qc,
      () => true,
      onSecondary,
      syncDesktopInventorySnapshot,
      "u-1",
    )).toBeNull()

    // Primary desktop when inventory is fresh -> returns issuedAt directly
    mocks.getDesktopOwnerState.mockResolvedValueOnce(desktopState)
    expect(await refreshDesktopPrimaryAndCrl(qc, () => true, onSecondary, syncDesktopInventorySnapshot, "u-1")).toBe(
      server.revocationList.issuedAt,
    )
  })

  it("covers useOwnerSecurityInventory web proof verification, enable/remove/switch actions, error paths, and retry", async () => {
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
      ...devA,
      deviceKeyId: "F".repeat(22),
      deviceLabel: "VPS Bot",
      allowedScopes: ["bot:message"] as ["bot:message"],
      lastActiveAt: 0,
    }
    const { pubKey, desktopState, server } = await makeSignedInventory("u-1", "Main Mac", 2, [devA, devBotOnly])

    // 1. Web viewer with valid local cert verifies server ownerAuth proof
    mocks.apiFetch.mockImplementation(async (_url: string, init?: { method?: string }) =>
      init?.method === "PUT" ? { ok: true } : server,
    )
    mocks.getStoredDeviceAuth.mockResolvedValue({
      ownerUserId: "u-1",
      deviceKeyId: devA.deviceKeyId,
      ownerRootPubKey: pubKey,
      minRevocationRev: 1,
      cert: {
        ownerUserId: "u-1",
        issuerKeyId: desktopState.rootKeyId,
        expiresAt: Date.now() + 86_400_000,
        maxLifetimeExp: Date.now() + 86_400_000 * 30,
      },
    })

    let latest!: ReturnType<typeof useOwnerSecurityInventory>
    function Probe({ enabled = true }: { enabled?: boolean }) {
      latest = useOwnerSecurityInventory({ enabled })
      return (
        <div>
          <button type="button" onClick={latest.onRetry}>retry</button>
          <button type="button" onClick={() => latest.onRemoveDevice("D".repeat(22))}>remove</button>
          {latest.onEnableProtection && (
            <button type="button" onClick={latest.onEnableProtection}>enable</button>
          )}
          {latest.onSwitchToThisComputer && (
            <button type="button" onClick={latest.onSwitchToThisComputer}>switch</button>
          )}
        </div>
      )
    }

    const qc1 = new QueryClient({ defaultOptions: { queries: { retry: false } } })
    const view1 = render(<QueryClientProvider client={qc1}><Probe /></QueryClientProvider>)
    await waitFor(() => expect(latest.trustedDevices).toHaveLength(2))
    expect(latest.trustedDevices[0]!.current).toBe(true)
    expect(latest.trustedDevices[1]!.needsUpdate).toBe(true)
    // Non-main computer attempting remove shows error toast
    fireEvent.click(view1.getByText("remove"))
    expect(mocks.toastError).toHaveBeenCalled()
    fireEvent.click(view1.getByText("retry"))
    view1.unmount()

    // 2. Web viewer when server ownerAuth minRevocationRev < local.minRevocationRev -> unverified error!
    mocks.getStoredDeviceAuth.mockResolvedValue({
      ownerUserId: "u-1",
      deviceKeyId: devA.deviceKeyId,
      ownerRootPubKey: pubKey,
      minRevocationRev: 99,
      cert: {
        ownerUserId: "u-1",
        issuerKeyId: desktopState.rootKeyId,
        expiresAt: Date.now() + 86_400_000,
        maxLifetimeExp: Date.now() + 86_400_000 * 30,
      },
    })
    const qc2 = new QueryClient({ defaultOptions: { queries: { retry: false } } })
    const view2 = render(<QueryClientProvider client={qc2}><Probe /></QueryClientProvider>)
    await waitFor(() => expect(latest.error).toBeTruthy())
    view2.unmount()

    // 3. Desktop main computer: enableProtection (ok_sync_pending + unavailable error) & removeDevice (cancelled, ok, sync fail, throw)
    mocks.isTauri = true
    mocks.isDesktop = true
    mocks.desktopAvailable = true
    mocks.getDesktopOwnerState.mockResolvedValue(desktopState)
    mocks.getStoredDeviceAuth.mockResolvedValue(null)
    const qc3 = new QueryClient({ defaultOptions: { queries: { retry: false } } })
    const view3 = render(<QueryClientProvider client={qc3}><Probe /></QueryClientProvider>)
    await waitFor(() => expect(latest.viewerRole).toBe("main_computer"))

    // Enable -> ok_sync_pending (commit succeeds, sync PUT succeeds)
    mocks.prepareEnableProtectionOnDesktop.mockResolvedValueOnce({ status: "ready", state: desktopState })
    mocks.commitPrimaryOnDesktop.mockResolvedValueOnce({ status: "bootstrapped", daemonSynced: false })
    fireEvent.click(view3.getByText("enable"))
    await waitFor(() => expect(mocks.toastWarning).toHaveBeenCalled())

    // Enable -> unavailable error
    mocks.prepareEnableProtectionOnDesktop.mockResolvedValueOnce(null)
    fireEvent.click(view3.getByText("enable"))
    await waitFor(() => expect(mocks.toastError).toHaveBeenCalled())

    // Remove -> cancelled
    mocks.revokeDeviceOnDesktop.mockResolvedValueOnce({ status: "cancelled" })
    fireEvent.click(view3.getByText("remove"))
    await waitFor(() => expect(mocks.revokeDeviceOnDesktop).toHaveBeenCalledTimes(1))

    // Remove -> ok + sync succeeds
    mocks.revokeDeviceOnDesktop.mockResolvedValueOnce({ status: "revoked" })
    fireEvent.click(view3.getByText("remove"))
    await waitFor(() => expect(mocks.toastSuccess).toHaveBeenCalled())

    // Remove -> ok + sync fails -> warning toast
    mocks.revokeDeviceOnDesktop.mockResolvedValueOnce({ status: "revoked" })
    mocks.apiFetch.mockImplementationOnce(async (_url: string, init?: { method?: string }) => {
      if (init?.method === "PUT") throw new Error("sync 500")
      return server
    })
    fireEvent.click(view3.getByText("remove"))
    await waitFor(() => expect(mocks.toastWarning).toHaveBeenCalledTimes(2))

    // Remove -> unavailable throw -> error toast
    mocks.revokeDeviceOnDesktop.mockResolvedValueOnce(null)
    fireEvent.click(view3.getByText("remove"))
    await waitFor(() => expect(mocks.toastError).toHaveBeenCalled())

    // Disabled query returns null error
    view3.rerender(<QueryClientProvider client={qc3}><Probe enabled={false} /></QueryClientProvider>)
    expect(latest.error).toBeNull()
    view3.unmount()

    // 4. Desktop state & stored device fetch rejection fallbacks + secondary desktop switch error
    mocks.getDesktopOwnerState.mockRejectedValueOnce(new Error("state boom"))
    mocks.getStoredDeviceAuth.mockRejectedValueOnce(new Error("idb boom"))
    const qc4 = new QueryClient({ defaultOptions: { queries: { retry: false } } })
    const view4 = render(<QueryClientProvider client={qc4}><Probe /></QueryClientProvider>)
    await waitFor(() => expect(latest.viewerRole).toBe("secondary_desktop"))
    mocks.prepareRebindPrimaryOnDesktop.mockResolvedValueOnce({ status: "ready", state: desktopState })
    mocks.commitPrimaryOnDesktop.mockResolvedValueOnce({ status: "rebound", daemonSynced: false })
    fireEvent.click(view4.getByText("switch"))
    await waitFor(() => expect(mocks.toastWarning).toHaveBeenCalled())
    mocks.prepareRebindPrimaryOnDesktop.mockRejectedValueOnce(new Error("switch boom"))
    fireEvent.click(view4.getByText("switch"))
    await waitFor(() => expect(mocks.toastError).toHaveBeenCalled())
    view4.unmount()
  })
})
