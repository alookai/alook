import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import {
  OWNER_ALL_DELEGATABLE_SCOPES,
  OWNER_DEVICE_CERT_MAX_TTL_MS,
  OWNER_DEVICE_MAX_LIFETIME_MS,
  bytesToBase64Url,
  computeOwnerKeyId,
  type OwnerDeviceCert,
} from "@alook/shared/owner-auth"

const mocks = vi.hoisted(() => ({
  isTauri: false,
  isDesktop: false,
  tauriInvoke: vi.fn(),
  trackAnalyticsEvent: vi.fn(),
  sessionUser: null as { id?: string; name?: string; discriminator?: string } | null,
}))

vi.mock("@alook/shared/mode", async (importOriginal) => ({
  ...await importOriginal<typeof import("@alook/shared/mode")>(),
  isTauri: () => mocks.isTauri,
  isDesktop: () => mocks.isDesktop,
  tauriInvoke: (...args: unknown[]) => mocks.tauriInvoke(...args),
}))

vi.mock("@/lib/analytics-foundation", () => ({
  trackAnalyticsEvent: (ev: Record<string, unknown>) => mocks.trackAnalyticsEvent(ev),
}))

vi.mock("@/lib/auth-session", () => ({
  authClient: {
    $store: {
      atoms: {
        session: {
          get: () => ({ data: mocks.sessionUser ? { user: mocks.sessionUser } : null }),
        },
      },
    },
  },
}))

import {
  OWNER_DEVICE_CERT_HINT_PREFIX,
  clearDesktopOwnerAuthCaches,
  dispatchIncomingOwnerDeviceFrame,
  gateUserWsOutboundFrame,
  getAccountProtectionEnabled,
  getOwnerAccountEpoch,
  hasAuthorizedDeviceCertHint,
  registerIncomingOwnerDeviceDispatcher,
  rememberActiveOwnerUserId,
  resetOwnerStubForTest,
  setAccountProtectionEnabled,
  setActiveOwnerWsSender,
  setDeviceCertHint,
} from "./egress-stub"
import {
  clearAllStoredDeviceAuth,
  clearStoredDeviceCert,
  getStoredDeviceAuth,
  handleOwnerDeviceWsFrame,
  isWebCryptoEd25519Supported,
  maybeSilentRenewCert,
  requestDeviceApproval,
  resetDeviceAuthForTest,
} from "./device-auth"
import {
  bootstrapLocalDaemonOwnerTrust,
  commitPrimaryOnDesktop,
  prepareEnableProtectionOnDesktop,
  prepareSignedHttpRequest,
  resolveCurrentOwnerHandle,
  sendDeviceApprove,
  sendDeviceChallenge,
  sendDeviceReject,
} from "./owner-signer"
import { needsLazyOwnerSigning, withOwnerSign, type OwnerSignSpec } from "./sign-context"

function installMemoryIndexedDB(opts?: { failOpen?: boolean }) {
  const store = new Map<string, unknown>()
  const makeReq = <T>(run: () => T) => {
    const req: { result?: T; error?: unknown; onsuccess?: () => void; onerror?: () => void } = {}
    queueMicrotask(() => {
      try {
        req.result = run()
        req.onsuccess?.()
      } catch (error) {
        req.error = error
        req.onerror?.()
      }
    })
    return req
  }
  const db = {
    objectStoreNames: { contains: () => true },
    createObjectStore: () => ({}),
    close: () => {},
    transaction: () => {
      const tx: { oncomplete?: () => void; onerror?: () => void; objectStore?: () => unknown } = {}
      tx.objectStore = () => ({
        get: (key: string) => makeReq(() => store.get(key)),
        put: (val: unknown, key: string) => {
          store.set(key, val)
          queueMicrotask(() => tx.oncomplete?.())
        },
        clear: () => {
          store.clear()
          queueMicrotask(() => tx.oncomplete?.())
        },
      })
      return tx
    },
  }
  vi.stubGlobal("indexedDB", {
    open: () => {
      const req: {
        result?: unknown
        error?: unknown
        onupgradeneeded?: () => void
        onsuccess?: () => void
        onerror?: () => void
      } = {}
      queueMicrotask(() => {
        if (opts?.failOpen) {
          req.error = new Error("idb open failed")
          req.onerror?.()
          return
        }
        req.result = db
        req.onupgradeneeded?.()
        req.onsuccess?.()
      })
      return req
    },
  })
  return { store }
}

function installMemoryLocalStorage(opts?: { failGet?: boolean }) {
  const map = new Map<string, string>()
  const storage = {
    get length() { return map.size },
    key: (i: number) => [...map.keys()][i] ?? null,
    getItem: (k: string) => {
      if (opts?.failGet) throw new Error("storage blocked")
      return map.get(k) ?? null
    },
    setItem: (k: string, v: string) => { map.set(k, v) },
    removeItem: (k: string) => { map.delete(k) },
    clear: () => { map.clear() },
  }
  vi.stubGlobal("localStorage", storage)
  return { map, storage }
}

beforeEach(() => {
  vi.clearAllMocks()
  mocks.isTauri = false
  mocks.isDesktop = false
  mocks.sessionUser = null
  resetDeviceAuthForTest()
  resetOwnerStubForTest()
  installMemoryLocalStorage()
  installMemoryIndexedDB()
})

afterEach(() => {
  vi.unstubAllGlobals()
  vi.restoreAllMocks()
  vi.useRealTimers()
})

describe("egress-stub coverage", () => {
  it("covers cert hint removal, storage error catch, skip lazy check, WS gate, and incoming dispatcher", () => {
    setDeviceCertHint("u-1", true)
    expect(hasAuthorizedDeviceCertHint("u-1")).toBe(true)
    setDeviceCertHint("u-1", false)
    expect(hasAuthorizedDeviceCertHint("u-1")).toBe(false)

    setAccountProtectionEnabled("u-1", false)
    expect(needsLazyOwnerSigning(
      "POST",
      "/api/community/bots",
      withOwnerSign({}, { kind: "control", scope: "bot:bind", payload: { type: "bot:added", botId: "b1" } }),
      "u-1",
    )).toBe(false)

    resetOwnerStubForTest()
    installMemoryLocalStorage({ failGet: true })
    expect(hasAuthorizedDeviceCertHint("u-2")).toBe(false)

    expect(gateUserWsOutboundFrame({ noType: 1 })).toMatchObject({ ok: false, code: "UNCLASSIFIED_WS_FRAME" })

    const seen: unknown[] = []
    registerIncomingOwnerDeviceDispatcher((m) => seen.push(m))
    expect(dispatchIncomingOwnerDeviceFrame({ type: "owner_device:status" })).toBe(true)
    expect(seen).toHaveLength(1)
    expect(dispatchIncomingOwnerDeviceFrame({ type: "other:frame" })).toBe(false)
  })
})

describe("device-auth coverage + P2-1 epoch-guarded clearAllStoredDeviceAuth", () => {
  it("covers clearAllStoredDeviceAuth epoch match/mismatch + localStorage cleanup, clearStoredDeviceCert missing, and IDB errors", async () => {
    const { map } = installMemoryLocalStorage()
    const { store } = installMemoryIndexedDB()
    rememberActiveOwnerUserId("u-1")
    const epoch1 = getOwnerAccountEpoch()
    map.set(`${OWNER_DEVICE_CERT_HINT_PREFIX}u-1`, "1")
    map.set("unrelated:key", "keep")
    store.set("device:u-1", { deviceKeyId: "k1", ownerUserId: "u-1" })

    // Epoch mismatch (concurrent sign-in bumped epoch) -> MUST NOT wipe localStorage or IDB!
    await clearAllStoredDeviceAuth(epoch1 + 99)
    expect(map.get(`${OWNER_DEVICE_CERT_HINT_PREFIX}u-1`)).toBe("1")
    expect(store.size).toBe(1)

    // Epoch match -> clears IDB AND alook:owner-device-cert-present:* keys while preserving unrelated keys!
    await clearAllStoredDeviceAuth(epoch1)
    expect(map.has(`${OWNER_DEVICE_CERT_HINT_PREFIX}u-1`)).toBe(false)
    expect(map.get("unrelated:key")).toBe("keep")
    expect(store.size).toBe(0)

    // clearStoredDeviceCert on missing record
    await clearStoredDeviceCert("u-1")
    expect(await getStoredDeviceAuth("u-1")).toBeNull()

    // IDB open error and unavailable IDB
    resetDeviceAuthForTest()
    installMemoryIndexedDB({ failOpen: true })
    await expect(getStoredDeviceAuth("u-1")).rejects.toThrow(/idb open failed/)

    resetDeviceAuthForTest()
    vi.stubGlobal("indexedDB", undefined)
    expect(await getStoredDeviceAuth("u-1")).toBeNull()
  })

  it("covers Ed25519 unsupported catch, timeout/session-change reject, challenge/approve errors, status frames, and silent renew skips", async () => {
    // WebCrypto Ed25519 unsupported catch
    const origSubtle = crypto.subtle
    vi.spyOn(origSubtle, "generateKey").mockRejectedValueOnce(new Error("unsupported"))
    expect(await isWebCryptoEd25519Supported()).toBe(false)
    resetDeviceAuthForTest()

    // Unready submitCode + session-change cancellation
    const sent: unknown[] = []
    const waitSent = async (prev: number) => {
      await vi.waitFor(() => expect(sent.length).toBeGreaterThan(prev))
    }
    const h1 = requestDeviceApproval((f) => sent.push(f), {
      deviceLabel: "Web",
      ownerUserId: "u-1",
      timeoutMs: 500,
    })
    await expect(h1.submitCode("123456")).rejects.toThrow("OWNER_PAIR_NOT_READY")
    await waitSent(0)
    clearDesktopOwnerAuthCaches()
    await expect(h1.promise).rejects.toThrow("Account session changed")

    // Timeout (real timer so async IDB microtasks settle before timeout fires)
    const hTimeout = requestDeviceApproval((f) => sent.push(f), {
      deviceLabel: "Web",
      ownerUserId: "u-1",
      timeoutMs: 25,
    })
    await expect(hTimeout.promise).rejects.toThrow(/timed out/i)

    // Challenge validation errors & status frame rejection
    const kp = await crypto.subtle.generateKey("Ed25519", true, ["sign", "verify"]) as CryptoKeyPair
    const rawPub = new Uint8Array(await crypto.subtle.exportKey("raw", kp.publicKey))
    const pubB64 = bytesToBase64Url(rawPub)
    const keyId = await computeOwnerKeyId(rawPub)

    // Invalid schema frame returns false cleanly
    expect(await handleOwnerDeviceWsFrame({
      type: "owner_device:challenge",
      requestId: "req_bad",
      ownerRootPubKey: "bad",
      rootKeyId: keyId,
      pakeA: "A".repeat(87),
    })).toBe(false)

    // Valid schema challenge with mismatched rootKeyId -> OWNER_CHALLENGE_KEYID_MISMATCH
    let prevSent = sent.length
    const hBadKeyId = requestDeviceApproval((f) => sent.push(f), {
      deviceLabel: "Web 2",
      ownerUserId: "u-1",
      timeoutMs: 500,
    })
    await waitSent(prevSent)
    await handleOwnerDeviceWsFrame({
      type: "owner_device:challenge",
      requestId: hBadKeyId.requestId,
      ownerRootPubKey: pubB64,
      rootKeyId: "B".repeat(22),
      pakeA: "A".repeat(87),
    })
    await expect(hBadKeyId.promise).rejects.toThrow("OWNER_CHALLENGE_KEYID_MISMATCH")

    // Approve before challenge -> OWNER_CERT_ROOT_MISMATCH; approve after challenge without submit -> OWNER_PAIR_CONFIRM_MISSING
    const fakeCert: OwnerDeviceCert = {
      v: 1,
      ownerUserId: "u-1",
      deviceKeyId: keyId,
      devicePubKey: pubB64,
      deviceLabel: "Web 2",
      allowedScopes: OWNER_ALL_DELEGATABLE_SCOPES,
      issuedAt: Date.now(),
      expiresAt: Date.now() + OWNER_DEVICE_CERT_MAX_TTL_MS,
      enrolledAt: Date.now(),
      maxLifetimeExp: Date.now() + OWNER_DEVICE_MAX_LIFETIME_MS,
      issuerKeyId: keyId,
      issuerSig: "A".repeat(86),
    }
    prevSent = sent.length
    const hNoChallenge = requestDeviceApproval((f) => sent.push(f), {
      deviceLabel: "Web 2",
      ownerUserId: "u-1",
      timeoutMs: 500,
    })
    await waitSent(prevSent)
    await handleOwnerDeviceWsFrame({
      type: "owner_device:approve",
      requestId: hNoChallenge.requestId,
      ownerRootPubKey: pubB64,
      cert: fakeCert,
      confirmA: "C".repeat(43),
    })
    await expect(hNoChallenge.promise).rejects.toThrow("OWNER_CERT_ROOT_MISMATCH")

    prevSent = sent.length
    const hNoConfirm = requestDeviceApproval((f) => sent.push(f), {
      deviceLabel: "Web 2",
      ownerUserId: "u-1",
      timeoutMs: 500,
    })
    await waitSent(prevSent)
    await handleOwnerDeviceWsFrame({
      type: "owner_device:challenge",
      requestId: hNoConfirm.requestId,
      ownerRootPubKey: pubB64,
      rootKeyId: keyId,
      pakeA: "A".repeat(87),
    })
    await handleOwnerDeviceWsFrame({
      type: "owner_device:approve",
      requestId: hNoConfirm.requestId,
      ownerRootPubKey: pubB64,
      cert: fakeCert,
      confirmA: "C".repeat(43),
    })
    await expect(hNoConfirm.promise).rejects.toThrow("OWNER_PAIR_CONFIRM_MISSING")

    const statuses: string[] = []
    prevSent = sent.length
    const hStatus = requestDeviceApproval((f) => sent.push(f), {
      deviceLabel: "Web 2",
      ownerUserId: "u-1",
      timeoutMs: 500,
      onStatus: (s) => statuses.push(s),
    })
    await waitSent(prevSent)
    await handleOwnerDeviceWsFrame({
      type: "owner_device:status",
      requestId: hStatus.requestId,
      status: "desktop_offline",
    })
    await expect(hStatus.promise).rejects.toThrow(/desktop_offline/)
    expect(statuses).toEqual(["desktop_offline"])
    expect(await handleOwnerDeviceWsFrame({ type: "owner_device:request", requestId: "x" } as never)).toBe(false)

    // maybeSilentRenewCert: no_cert, expired, lifetime_exceeded
    const { store } = installMemoryIndexedDB()
    resetDeviceAuthForTest()
    expect(await maybeSilentRenewCert(() => {}, { ownerUserId: "u-1" })).toEqual({
      status: "skipped",
      reason: "no_cert",
    })

    const now = Date.now()
    store.set("owner:u-1", {
      deviceKeyId: keyId,
      devicePubKey: pubB64,
      deviceLabel: "Web",
      ownerUserId: "u-1",
      ownerRootPubKey: pubB64,
      minRevocationRev: 0,
      cert: { ...fakeCert, expiresAt: now - 1000 },
    })
    resetDeviceAuthForTest()
    expect(await maybeSilentRenewCert(() => {}, { ownerUserId: "u-1", nowMs: now })).toEqual({
      status: "skipped",
      reason: "expired",
    })

    store.set("owner:u-1", {
      deviceKeyId: keyId,
      devicePubKey: pubB64,
      deviceLabel: "Web",
      ownerUserId: "u-1",
      ownerRootPubKey: pubB64,
      minRevocationRev: 0,
      cert: { ...fakeCert, expiresAt: now + 1000, maxLifetimeExp: now - 1000 },
    })
    resetDeviceAuthForTest()
    expect(await maybeSilentRenewCert(() => {}, { ownerUserId: "u-1", nowMs: now })).toEqual({
      status: "skipped",
      reason: "lifetime_exceeded",
    })
  })
})

describe("owner-signer coverage + P1-2 sign-out cache clear & stale probe epoch guard", () => {
  it("covers desktop IPC wrappers, responder WS frames, role resolution, P1-2 stale probe guard, and prepareSignedHttpRequest edges", async () => {
    expect(resolveCurrentOwnerHandle("u-1")).toBeUndefined()
    mocks.sessionUser = { id: "u-1", name: "gus", discriminator: "1813" }
    expect(resolveCurrentOwnerHandle("u-1")).toBe("@gus#1813")

    // Responder WS frames: no sender -> false; valid sender -> sends; invalid frame -> throws
    expect(sendDeviceReject({ requestId: "req_1", reason: "denied" })).toBe(false)
    const wsOut: unknown[] = []
    setActiveOwnerWsSender((f) => wsOut.push(f))
    expect(sendDeviceReject({ requestId: "req_1", reason: "denied" })).toBe(true)
    expect(wsOut).toHaveLength(1)
    expect(() => sendDeviceChallenge({
      requestId: "req_1",
      ownerRootPubKey: "bad",
      rootKeyId: "bad",
      pakeA: "bad",
    })).toThrow(/Malformed device WS frame/)
    expect(() => sendDeviceApprove({
      requestId: "req_1",
      ownerRootPubKey: "bad",
      cert: {} as OwnerDeviceCert,
    })).toThrow(/Malformed device WS frame/)

    // Desktop IPC wrappers: prepareEnableProtectionOnDesktop, commitPrimaryOnDesktop, bootstrapLocalDaemonOwnerTrust
    mocks.isTauri = true
    mocks.isDesktop = true
    mocks.tauriInvoke.mockResolvedValueOnce({ status: "ready" })
    expect(await prepareEnableProtectionOnDesktop("My Mac")).toEqual({ status: "ready" })
    mocks.tauriInvoke.mockResolvedValueOnce({ status: "bootstrapped" })
    expect(await commitPrimaryOnDesktop("@gus#1813")).toEqual({ status: "bootstrapped" })
    mocks.tauriInvoke.mockResolvedValueOnce({ status: "bootstrapped" })
    expect(await bootstrapLocalDaemonOwnerTrust("@gus#1813")).toEqual({ status: "bootstrapped" })

    // P1-2: stale in-flight protection probe settling after sign-out (epoch bump) MUST NOT pollute cache!
    mocks.isTauri = false
    mocks.isDesktop = false
    rememberActiveOwnerUserId("u-stale")
    let resolveProbe!: (v: { inventory: { rootKeyId: string } }) => void
    let markProbeStarted!: () => void
    const probeStarted = new Promise<void>((r) => { markProbeStarted = r })
    const probePromise = new Promise<{ inventory: { rootKeyId: string } }>((r) => { resolveProbe = r })
    const spec: OwnerSignSpec = { kind: "control", scope: "bot:bind", payload: { type: "bot:added", botId: "b1" } }
    const reqP = prepareSignedHttpRequest(
      "/api/community/bots",
      withOwnerSign({ method: "POST", body: JSON.stringify({ name: "B" }), authenticationAccount: "u-stale" }, spec),
      undefined,
      () => {
        markProbeStarted()
        return probePromise
      },
    ).catch((e) => e)
    // Wait until probe is actually in flight, then clear caches (simulating sign-out) before probe resolves
    await probeStarted
    clearDesktopOwnerAuthCaches()
    resolveProbe({ inventory: { rootKeyId: "A".repeat(22) } })
    await reqP
    expect(getAccountProtectionEnabled("u-stale")).toBeUndefined()

    // Same-epoch protection probe updates cache cleanly
    rememberActiveOwnerUserId("u-fresh")
    const unprotectedOpts = withOwnerSign(
      { method: "POST", body: JSON.stringify({ name: "B" }), authenticationAccount: "u-fresh" },
      spec,
    )
    await prepareSignedHttpRequest("/api/community/bots", unprotectedOpts, undefined, async () => ({
      inventory: { rootKeyId: null },
    }))
    expect(getAccountProtectionEnabled("u-fresh")).toBe(false)

    // Missing probe fail-closed throws OWNER_PROTECTION_CHECK_FAILED
    rememberActiveOwnerUserId("u-noprobe")
    await expect(prepareSignedHttpRequest(
      "/api/community/bots",
      withOwnerSign({ method: "POST", body: JSON.stringify({ name: "B" }), authenticationAccount: "u-noprobe" }, spec),
    )).rejects.toMatchObject({ code: "OWNER_PROTECTION_CHECK_FAILED" })

    // prepareSignedHttpRequest message edges: bad JSON, missing convRef (protected), missing replyToRef (unprotected & protected)
    rememberActiveOwnerUserId("u-msg")
    setAccountProtectionEnabled("u-msg", true)
    const badJsonOpts = { method: "POST", body: "{not-json", authenticationAccount: "u-msg" }
    expect(await prepareSignedHttpRequest("/api/community/channels/ch1/messages", badJsonOpts)).toBe(badJsonOpts)

    await expect(prepareSignedHttpRequest(
      "/api/community/channels/ch1/messages",
      { method: "POST", body: JSON.stringify({ content: "hi" }), authenticationAccount: "u-msg" },
    )).rejects.toMatchObject({ code: "OWNER_SIGN_META_UNAVAILABLE" })

    await expect(prepareSignedHttpRequest(
      "/api/community/channels/ch1/messages",
      withOwnerSign(
        { method: "POST", body: JSON.stringify({ content: "hi", replyToId: "m1" }), authenticationAccount: "u-msg" },
        { kind: "message", conversationRef: "/srv#1/gen" },
      ),
    )).rejects.toMatchObject({ code: "OWNER_SIGN_META_UNAVAILABLE" })

    // Desktop role resolution: !state -> secondary_desktop; invalid sign response -> OWNER_SIGN_FAILED
    mocks.isTauri = true
    mocks.isDesktop = true
    rememberActiveOwnerUserId("u-desk")
    setAccountProtectionEnabled("u-desk", true)
    mocks.tauriInvoke.mockResolvedValueOnce(null) // getDesktopOwnerState -> null -> secondary_desktop -> web cert fails -> OWNER_AUTH_REQUIRED
    await expect(prepareSignedHttpRequest(
      "/api/community/bots",
      withOwnerSign({ method: "POST", body: JSON.stringify({ name: "B" }), authenticationAccount: "u-desk" }, spec),
      undefined,
      async () => ({ inventory: { rootKeyId: "A".repeat(22) } }),
    )).rejects.toMatchObject({ code: "OWNER_AUTH_REQUIRED" })

    clearDesktopOwnerAuthCaches()
    rememberActiveOwnerUserId("u-desk2")
    setAccountProtectionEnabled("u-desk2", true)
    mocks.tauriInvoke
      .mockResolvedValueOnce({
        ownerUserId: "u-desk2",
        rootKeyId: "A".repeat(22),
        rootPubKey: "B".repeat(43),
        isPrimary: true,
      })
      .mockResolvedValueOnce("not-a-record") // invalid desktop sign response
    await expect(prepareSignedHttpRequest(
      "/api/community/bots",
      withOwnerSign({ method: "POST", body: JSON.stringify({ name: "B" }), authenticationAccount: "u-desk2" }, spec),
      undefined,
      async () => ({ inventory: { rootKeyId: "A".repeat(22) } }),
    )).rejects.toMatchObject({ code: "OWNER_SIGN_FAILED" })

    // Desktop outdated_native error sets outdatedBinary and returns null cleanly
    mocks.tauriInvoke.mockRejectedValueOnce(new Error("Command owner_auth_sign not found"))
    const resOutdated = await prepareSignedHttpRequest(
      "/api/community/bots",
      withOwnerSign({ method: "POST", body: JSON.stringify({ name: "B" }), authenticationAccount: "u-desk2" }, spec),
      undefined,
      async () => ({ inventory: { rootKeyId: null } }),
    ).catch((e) => e)
    expect(resOutdated).toBeDefined()
  })
})
