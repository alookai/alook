import { mkdtempSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import {
  OWNER_MESSAGE_AUTH_EMBED_KIND,
  base64UrlToBytes,
  bytesToBase64Url,
  computeOwnerKeyId,
  computeQrCertReqMac,
  computeQrCertRespMac,
  computeSha256Hex,
  type OwnerDeviceCert,
} from "@alook/shared/owner-auth"
import { OwnerMessageTrust } from "../../../../daemon/src/auth/owner-message-trust"
import { OwnerTrustStore } from "../../../../daemon/src/auth/owner-trust-store"

const mocks = vi.hoisted(() => ({
  isTauri: vi.fn(() => false),
  isDesktop: vi.fn(() => false),
  isMobile: vi.fn(() => false),
  tauriInvoke: vi.fn(),
  trackAnalyticsEvent: vi.fn(),
  getOwnerSecurityInventory: vi.fn<() => Promise<{ inventory?: { primaryDeviceLabel?: string } }>>(async () => ({
    inventory: { primaryDeviceLabel: "Gus Custom Mac" },
  })),
  putOwnerSecurityInventory: vi.fn<(...args: unknown[]) => Promise<Record<string, unknown>>>(async () => ({})),
}))

vi.mock("@alook/shared/mode", () => ({
  isTauri: mocks.isTauri,
  isDesktop: mocks.isDesktop,
  isMobile: mocks.isMobile,
  tauriInvoke: mocks.tauriInvoke,
}))

vi.mock("@/lib/analytics-foundation", () => ({
  trackAnalyticsEvent: (event: Record<string, unknown>) => mocks.trackAnalyticsEvent(event),
}))

vi.mock("@/lib/alook-sdk", () => ({
  webInternalTransport: {
    getOwnerSecurityInventory: () => mocks.getOwnerSecurityInventory(),
    putOwnerSecurityInventory: (...args: unknown[]) => mocks.putOwnerSecurityInventory(...args),
  },
}))

import { createOwnerKeyFixture, type OwnerKeyFixture } from "@/test/owner-auth-fixtures"
import {
  discardPendingDeviceIdentity,
  getStoredDeviceAuth,
  installPendingDeviceCert,
  preparePendingDeviceIdentity,
  resetDeviceAuthForTest,
  signEnvelopeWithDeviceCert,
} from "./device-auth"
import { hasAuthorizedDeviceCertHint, setDesktopRole } from "./egress-stub"
import { resetOwnerSignerForTest } from "./owner-signer"
import {
  approveWithQrDeviceCert,
  createPrimaryDesktopQrSecret,
  detectQrDeviceLabel,
  discardPendingQrDeviceKey,
  isMobileHandoffQrCertEmitEnabled,
  persistQrDeviceCertBundle,
  prepareForwardQrClaimCert,
} from "./qr-device-cert"

function installMemoryIndexedDB() {
  const stores = new Map<string, Map<string, unknown>>()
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
  vi.stubGlobal("indexedDB", {
    open: () => {
      const req: { result?: unknown; onupgradeneeded?: () => void; onsuccess?: () => void } = {}
      const db = {
        objectStoreNames: { contains: (s: string) => stores.has(s) },
        createObjectStore: (s: string) => { if (!stores.has(s)) stores.set(s, new Map()) },
        close: () => {},
        onclose: null as (() => void) | null,
        onversionchange: null as (() => void) | null,
        transaction: (storeName: string) => {
          const map = stores.get(storeName) ?? new Map<string, unknown>()
          stores.set(storeName, map)
          const tx: { oncomplete?: () => void; objectStore: () => unknown } = {
            objectStore: () => ({
              get: (k: string) => makeReq(() => map.get(k)),
              getAllKeys: () => makeReq(() => [...map.keys()]),
              openCursor: () => {
                const entries = [...map.entries()]
                let idx = 0
                const req: { result?: unknown; onsuccess?: () => void } = {}
                const step = () => {
                  queueMicrotask(() => {
                    if (idx >= entries.length) {
                      req.result = null
                      req.onsuccess?.()
                      tx.oncomplete?.()
                      return
                    }
                    const [key, value] = entries[idx++]!
                    req.result = {
                      key,
                      value,
                      delete: () => { map.delete(key) },
                      continue: () => { step() },
                    }
                    req.onsuccess?.()
                  })
                }
                step()
                return req
              },
              put: (v: unknown, k: string) => {
                map.set(k, v)
                queueMicrotask(() => tx.oncomplete?.())
              },
              delete: (k: string) => {
                map.delete(k)
                queueMicrotask(() => tx.oncomplete?.())
              },
              clear: () => {
                map.clear()
                queueMicrotask(() => tx.oncomplete?.())
              },
            }),
          }
          return tx
        },
      }
      queueMicrotask(() => {
        req.result = db
        req.onupgradeneeded?.()
        req.onsuccess?.()
      })
      return req
    },
  })
  return stores
}

function installMemoryLocalStorage() {
  const map = new Map<string, string>()
  vi.stubGlobal("localStorage", {
    get length() { return map.size },
    key: (i: number) => [...map.keys()][i] ?? null,
    getItem: (k: string) => map.get(k) ?? null,
    setItem: (k: string, v: string) => { map.set(k, v) },
    removeItem: (k: string) => { map.delete(k) },
    clear: () => { map.clear() },
  })
  return map
}

function createDesktopStageSimulator(root: OwnerKeyFixture, ownerUserId: string) {
  const staged = new Map<string, string>()
  const committed: OwnerDeviceCert[] = []
  const revoked = new Set<string>()
  let revocationRev = 2
  let seq = 0
  const invoke = async (cmd: string, args?: Record<string, unknown>) => {
    if (cmd === "owner_auth_get_state") {
      const signed = await root.makeSignedInventory("Mac", revocationRev, committed.map((c) => ({
        deviceKeyId: c.deviceKeyId,
        devicePubKey: c.devicePubKey,
        deviceLabel: c.deviceLabel,
        allowedScopes: c.allowedScopes,
        issuedAt: c.issuedAt,
        approvedAt: c.issuedAt,
        enrolledAt: c.enrolledAt,
        maxLifetimeExp: c.maxLifetimeExp,
        expiresAt: c.expiresAt,
        lastRenewedAt: c.issuedAt,
        lastActiveAt: c.issuedAt,
      })))
      const revocationList = await root.signCrl(revocationRev, [...revoked])
      return { ...signed.desktopState, revocationList, isPrimary: true }
    }
    if (cmd === "owner_auth_stage_qr_device") {
      const req = args as { devicePubKey: string; deviceLabel: string }
      const rawDev = base64UrlToBytes(req.devicePubKey)!
      const deviceKeyId = await computeOwnerKeyId(rawDev)
      if (revoked.has(deviceKeyId)) throw new Error("cannot approve a previously revoked device key")
      const cert = await root.issueCert({
        ownerUserId,
        devicePubKey: req.devicePubKey,
        deviceKeyId,
        deviceLabel: req.deviceLabel,
      })
      const existingIdx = committed.findIndex((c) => c.deviceKeyId === deviceKeyId)
      if (existingIdx >= 0) committed.splice(existingIdx, 1)
      committed.push(cert)
      const stageId = `stage_${++seq}_${"a".repeat(16)}`
      staged.set(stageId, deviceKeyId)
      return {
        status: "staged",
        stageId,
        cert,
        ownerRootPubKey: root.pubKey,
        rootKeyId: root.keyId,
        minRevocationRev: revocationRev,
      }
    }
    if (cmd === "owner_auth_commit_qr_device") {
      const stageId = (args as { stageId: string }).stageId
      const keyId = staged.get(stageId)
      staged.delete(stageId)
      const present = Boolean(keyId && !revoked.has(keyId) && committed.some((c) => c.deviceKeyId === keyId))
      return { status: "committed", committed: present }
    }
    if (cmd === "owner_auth_discard_qr_device") {
      const stageId = (args as { stageId: string }).stageId
      const keyId = staged.get(stageId)
      staged.delete(stageId)
      if (!keyId) return { status: "discarded", discarded: false }
      const idx = committed.findIndex((c) => c.deviceKeyId === keyId)
      if (idx >= 0) committed.splice(idx, 1)
      revoked.add(keyId)
      revocationRev += 1
      return { status: "discarded", discarded: true }
    }
    return null
  }
  return { invoke, staged, committed, revoked, getRevocationRev: () => revocationRev }
}

describe("qr-device-cert zero-trust cryptographic loop & red-team boundaries", () => {
  const tmpDirs: string[] = []
  let idbStores: Map<string, Map<string, unknown>>

  beforeEach(() => {
    vi.clearAllMocks()
    resetDeviceAuthForTest()
    resetOwnerSignerForTest()
    idbStores = installMemoryIndexedDB()
    installMemoryLocalStorage()
    mocks.isTauri.mockReturnValue(false)
    mocks.isDesktop.mockReturnValue(false)
    mocks.isMobile.mockReturnValue(false)
  })

  afterEach(() => {
    resetDeviceAuthForTest()
    resetOwnerSignerForTest()
    vi.unstubAllEnvs()
    vi.unstubAllGlobals()
    for (const dir of tmpDirs.splice(0)) rmSync(dir, { recursive: true, force: true })
  })

  it("completes Forward real Ed25519 loop and passes daemon OwnerMessageTrust", async () => {
    const ownerUserId = "owner_loop_1"
    const root = await createOwnerKeyFixture(ownerUserId)
    const sim = createDesktopStageSimulator(root, ownerUserId)
    const persistMock = vi.fn(async () => true)
    vi.stubGlobal("navigator", {
      userAgent: "Mozilla/5.0 (iPhone; CPU iPhone OS 18_0 like Mac OS X) Safari/604.1",
      storage: { persist: persistMock },
    })

    // --- A. Forward Mobile Handoff (Desktop shows #t=&s= -> Phone claims w/ reqMac -> Desktop verifies & commits) ---
    mocks.isTauri.mockReturnValue(true)
    mocks.isDesktop.mockReturnValue(true)
    mocks.tauriInvoke.mockImplementation(sim.invoke)
    const qrToken = "T".repeat(43)
    const qrSecret = await createPrimaryDesktopQrSecret()
    expect(qrSecret).toMatch(/^[A-Za-z0-9_-]{43}$/)

    mocks.isTauri.mockReturnValue(false)
    mocks.isDesktop.mockReturnValue(false)
    const fwdClaim = await prepareForwardQrClaimCert(qrToken, qrSecret!)
    expect(fwdClaim).not.toBeNull()
    expect(fwdClaim!.deviceLabel).toBe("Safari on iPhone")

    mocks.isTauri.mockReturnValue(true)
    mocks.isDesktop.mockReturnValue(true)
    let transmittedBundle: Parameters<typeof persistQrDeviceCertBundle>[0]["bundle"]
    const decisionRes = await approveWithQrDeviceCert({
      qrToken,
      qrSecret: qrSecret!,
      devicePubKey: fwdClaim!.devicePubKey,
      deviceLabel: fwdClaim!.deviceLabel,
      reqMac: fwdClaim!.reqMac,
      sendDecision: async (bundle) => {
        // Stage already persisted the trusted device before signing (zero ghost certs on crash).
        expect(sim.committed).toHaveLength(1)
        transmittedBundle = bundle
        return { ok: true, approved: true }
      },
      isAborted: () => false,
    })
    expect(decisionRes).toEqual({ ok: true, approved: true })
    expect(sim.committed).toHaveLength(1)
    expect(sim.staged.size).toBe(0)
    expect(transmittedBundle?.respMac).toMatch(/^[A-Za-z0-9_-]{43}$/)
    await vi.waitFor(() => {
      expect(mocks.putOwnerSecurityInventory).toHaveBeenCalledWith(
        expect.objectContaining({ primaryDeviceLabel: "Gus Custom Mac" }),
      )
    })

    // New device verifies all 3 P0-2 checks (ownerUserId, respMac, cert sig) and persists owner:<uid>
    mocks.isTauri.mockReturnValue(false)
    mocks.isDesktop.mockReturnValue(false)
    const persisted = await persistQrDeviceCertBundle({
      bundle: transmittedBundle,
      sessionUserId: ownerUserId,
      qrSecret: qrSecret!,
      qrToken,
      deviceKeyId: fwdClaim!.deviceKeyId,
      devicePubKey: fwdClaim!.devicePubKey,
    })
    expect(persisted).toBe(true)
    expect(persistMock).toHaveBeenCalledTimes(1)
    expect(hasAuthorizedDeviceCertHint(ownerUserId)).toBe(true)
    const stored = await getStoredDeviceAuth(ownerUserId)
    expect(stored?.cert?.devicePubKey).toBe(fwdClaim!.devicePubKey)
    expect(idbStores.get("device_identity")?.has(`pending:${fwdClaim!.deviceKeyId}`)).toBe(false)

    // New device signs real ownerMessageAuth envelope -> verified PASS by real daemon OwnerMessageTrust
    const clientMsgId = "msg_qr_loop_r2"
    const text = "Hello from zero-trust QR-certified iPhone!"
    const conversationRef = "/Alook#5620/general"
    const envelope = await signEnvelopeWithDeviceCert({
      ownerUserId,
      scope: "message:send",
      payload: {
        type: "message:send",
        conversationRef,
        senderUserId: ownerUserId,
        clientMsgId,
        textHash: await computeSha256Hex(text),
        attachmentIds: [],
        replyToRef: null,
      },
    })
    expect(envelope).not.toBeNull()

    const daemonDir = mkdtempSync(join(tmpdir(), "alook-qr-cert-r2-"))
    tmpDirs.push(daemonDir)
    const store = new OwnerTrustStore({ daemonDir, machineId: "cm_test_qr_r2" })
    expect(store.bootstrap({
      ownerUserId,
      ownerHandle: "gus#1813",
      ownerRootPubKey: root.pubKey,
      revocationList: await root.signCrl(2, []),
    }).ok).toBe(true)

    const trust = new OwnerMessageTrust(store)
    const dropped: unknown[] = []
    const verified = trust.verifyInboxMessage(
      {
        seq: "#1",
        channel: conversationRef,
        sender: "@gus#1813",
        content: { text },
        time: new Date().toISOString(),
        relation: "owner",
        _ownerAuth: { kind: OWNER_MESSAGE_AUTH_EMBED_KIND, v: 1, envelope: envelope!, clientMsgId },
      },
      { onDrop: (info) => { dropped.push(info) } },
    )
    expect(dropped).toEqual([])
    expect(verified?.relation).toBe("owner")
    expect(verified?.content.text).toBe(text)
  })

  it("blocks compromised-cloud attacks: swapped devicePubKey, forged rootPubKey, and cross-account cert", async () => {
    const ownerUserId = "owner_victim"
    const root = await createOwnerKeyFixture(ownerUserId)
    const attackerRoot = await createOwnerKeyFixture(ownerUserId)
    const otherOwnerRoot = await createOwnerKeyFixture("owner_other")
    const sim = createDesktopStageSimulator(root, ownerUserId)
    const qrToken = "Q".repeat(43)
    const qrSecret = "S".repeat(43)

    // Attack 1 (P0-1): Compromised cloud swaps devicePubKey in /status -> reqMac fails -> Rust stage NEVER called!
    const victimClaim = await prepareForwardQrClaimCert(qrToken, qrSecret)
    expect(victimClaim).not.toBeNull()
    const attackerKp = (await crypto.subtle.generateKey("Ed25519", true, ["sign", "verify"])) as CryptoKeyPair
    const attackerPub = bytesToBase64Url(new Uint8Array(await crypto.subtle.exportKey("raw", attackerKp.publicKey)))
    mocks.isTauri.mockReturnValue(true)
    mocks.isDesktop.mockReturnValue(true)
    mocks.tauriInvoke.mockImplementation(sim.invoke)
    let sentBundle: unknown = "unset"
    await approveWithQrDeviceCert({
      qrToken,
      qrSecret,
      devicePubKey: attackerPub,
      deviceLabel: victimClaim!.deviceLabel,
      reqMac: victimClaim!.reqMac,
      sendDecision: async (bundle) => {
        sentBundle = bundle
        return { ok: true, approved: true }
      },
      isAborted: () => false,
    })
    expect(sentBundle).toBeUndefined()
    expect(sim.committed).toHaveLength(0)
    expect(mocks.tauriInvoke).not.toHaveBeenCalledWith("owner_auth_stage_qr_device", expect.anything())
    expect(mocks.trackAnalyticsEvent).toHaveBeenCalledWith(
      expect.objectContaining({ name: "owner_auth.qr_cert_issue", outcome: "error", errorCode: "req_mac_invalid" }),
    )

    // Attack 2 (P0-2a): Compromised cloud injects its own valid rootPubKey + self-signed cert -> respMac fails!
    mocks.isTauri.mockReturnValue(false)
    mocks.isDesktop.mockReturnValue(false)
    const rawVictimPub = base64UrlToBytes(victimClaim!.devicePubKey)!
    const victimKeyId = await computeOwnerKeyId(rawVictimPub)
    const fakeRootCert = await attackerRoot.issueCert({
      ownerUserId,
      devicePubKey: victimClaim!.devicePubKey,
      deviceKeyId: victimKeyId,
    })
    expect(await persistQrDeviceCertBundle({
      bundle: { cert: fakeRootCert, ownerRootPubKey: attackerRoot.pubKey, respMac: "F".repeat(43) },
      sessionUserId: ownerUserId,
      qrSecret,
      qrToken,
      deviceKeyId: victimClaim!.deviceKeyId,
      devicePubKey: victimClaim!.devicePubKey,
    })).toBe(false)
    expect(hasAuthorizedDeviceCertHint(ownerUserId)).toBe(false)
    expect(mocks.trackAnalyticsEvent).toHaveBeenCalledWith(
      expect.objectContaining({
        name: "owner_auth.qr_cert_persist",
        outcome: "error",
        errorCode: "cert_resp_mac_invalid",
      }),
    )

    // Attack 3 (P0-2b): Cross-account cert (cert.ownerUserId !== sessionUserId) rejected even with valid respMac!
    const ctx3 = await prepareForwardQrClaimCert(qrToken, qrSecret)
    const crossCert = await otherOwnerRoot.issueCert({
      ownerUserId: "owner_other",
      devicePubKey: ctx3!.devicePubKey,
      deviceKeyId: ctx3!.deviceKeyId,
    })
    const crossRespMac = await computeQrCertRespMac(qrSecret, {
      qrToken,
      ownerRootPubKey: otherOwnerRoot.pubKey,
      ownerUserId: "owner_other",
      devicePubKey: ctx3!.devicePubKey,
      minRevocationRev: 0,
    })
    expect(await persistQrDeviceCertBundle({
      bundle: { cert: crossCert, ownerRootPubKey: otherOwnerRoot.pubKey, respMac: crossRespMac },
      sessionUserId: ownerUserId,
      qrSecret,
      qrToken,
      deviceKeyId: ctx3!.deviceKeyId,
      devicePubKey: ctx3!.devicePubKey,
    })).toBe(false)
    expect(mocks.trackAnalyticsEvent).toHaveBeenCalledWith(
      expect.objectContaining({
        name: "owner_auth.qr_cert_persist",
        outcome: "error",
        errorCode: "cert_owner_mismatch",
      }),
    )

    // Attack 4: bot:message scope, malformed cert, tampered pubkey, and forged sig all fail closed
    const ctx4 = await prepareForwardQrClaimCert(qrToken, qrSecret)
    const validRespMac = await computeQrCertRespMac(qrSecret, {
      qrToken,
      ownerRootPubKey: root.pubKey,
      ownerUserId,
      devicePubKey: ctx4!.devicePubKey,
      minRevocationRev: 2,
    })
    const botCert = await root.issueCert({
      ownerUserId,
      devicePubKey: ctx4!.devicePubKey,
      deviceKeyId: ctx4!.deviceKeyId,
      allowedScopes: ["bot:message"],
    })
    expect(await installPendingDeviceCert({
      cert: botCert,
      ownerRootPubKey: root.pubKey,
      respMac: validRespMac,
      qrSecret,
      qrToken,
      expectedOwnerUserId: ownerUserId,
      expectedDeviceKeyId: ctx4!.deviceKeyId,
      expectedDevicePubKey: ctx4!.devicePubKey,
      minRevocationRev: 2,
    })).toEqual({ ok: false, errorCode: "cert_scope_invalid" })

    const validCert = await root.issueCert({
      ownerUserId,
      devicePubKey: ctx4!.devicePubKey,
      deviceKeyId: ctx4!.deviceKeyId,
    })
    // Attack 5 (P2-2): Compromised cloud inflates minRevocationRev -> respMac rejects!
    expect(await installPendingDeviceCert({
      cert: validCert,
      ownerRootPubKey: root.pubKey,
      respMac: validRespMac,
      qrSecret,
      qrToken,
      expectedOwnerUserId: ownerUserId,
      expectedDeviceKeyId: ctx4!.deviceKeyId,
      expectedDevicePubKey: ctx4!.devicePubKey,
      minRevocationRev: 999_999_999,
    })).toEqual({ ok: false, errorCode: "cert_resp_mac_invalid" })

    expect(await installPendingDeviceCert({
      cert: { ...validCert, v: 99 } as unknown as OwnerDeviceCert,
      ownerRootPubKey: root.pubKey,
      respMac: validRespMac,
      qrSecret,
      qrToken,
      expectedOwnerUserId: ownerUserId,
      expectedDeviceKeyId: ctx4!.deviceKeyId,
      expectedDevicePubKey: ctx4!.devicePubKey,
      minRevocationRev: 2,
    })).toEqual({ ok: false, errorCode: "cert_malformed" })

    expect(await installPendingDeviceCert({
      cert: { ...validCert, issuerSig: "X".repeat(86) },
      ownerRootPubKey: root.pubKey,
      respMac: validRespMac,
      qrSecret,
      qrToken,
      expectedOwnerUserId: ownerUserId,
      expectedDeviceKeyId: ctx4!.deviceKeyId,
      expectedDevicePubKey: ctx4!.devicePubKey,
      minRevocationRev: 2,
    })).toEqual({ ok: false, errorCode: "cert_sig_invalid" })

    expect(await installPendingDeviceCert({
      cert: validCert,
      ownerRootPubKey: root.pubKey,
      respMac: validRespMac,
      qrSecret,
      qrToken,
      expectedOwnerUserId: ownerUserId,
      expectedDeviceKeyId: "missing_key_id_0123456",
      expectedDevicePubKey: ctx4!.devicePubKey,
      minRevocationRev: 2,
    })).toEqual({ ok: false, errorCode: "pending_key_missing" })

    const mismatchedDevCert = await root.issueCert({
      ownerUserId,
      devicePubKey: attackerPub,
      deviceKeyId: await computeOwnerKeyId(base64UrlToBytes(attackerPub)!),
    })
    expect(await installPendingDeviceCert({
      cert: mismatchedDevCert,
      ownerRootPubKey: root.pubKey,
      respMac: validRespMac,
      qrSecret,
      qrToken,
      expectedOwnerUserId: ownerUserId,
      expectedDeviceKeyId: ctx4!.deviceKeyId,
      expectedDevicePubKey: ctx4!.devicePubKey,
      minRevocationRev: 2,
    })).toEqual({ ok: false, errorCode: "cert_pubkey_mismatch" })
  })

  it("discards staged Rust device on decision failure/abort and isolates pending IDB keys", async () => {
    const ownerUserId = "owner_ghost"
    const root = await createOwnerKeyFixture(ownerUserId)
    const sim = createDesktopStageSimulator(root, ownerUserId)
    const qrToken = "G".repeat(43)
    const qrSecret = "H".repeat(43)

    // P1-3: Concurrent preparePendingDeviceIdentity calls produce distinct pending:<deviceKeyId> entries!
    const [p1, p2] = await Promise.all([
      preparePendingDeviceIdentity("Chrome 1"),
      preparePendingDeviceIdentity("Chrome 2"),
    ])
    expect(p1 && p2).toBeTruthy()
    expect(p1!.deviceKeyId).not.toBe(p2!.deviceKeyId)
    const storeMap = idbStores.get("device_identity")!
    expect(storeMap.has(`pending:${p1!.deviceKeyId}`)).toBe(true)
    expect(storeMap.has(`pending:${p2!.deviceKeyId}`)).toBe(true)
    // Stale (>10m) pending entries are pruned on next prepare
    storeMap.set("pending:stale_old_key_01234567", { createdAt: Date.now() - 11 * 60_000 })
    const p3 = await preparePendingDeviceIdentity("Chrome 3")
    await new Promise((r) => setTimeout(r, 0))
    expect(storeMap.has("pending:stale_old_key_01234567")).toBe(false)
    await discardPendingQrDeviceKey(p1!.deviceKeyId)
    await discardPendingDeviceIdentity(p2!.deviceKeyId)
    await discardPendingDeviceIdentity(p3!.deviceKeyId)
    expect(storeMap.has(`pending:${p1!.deviceKeyId}`)).toBe(false)

    // P1-2: Decision returns not-ok -> discard revokes staged device, 0 ghost devices remain!
    mocks.isTauri.mockReturnValue(true)
    mocks.isDesktop.mockReturnValue(true)
    mocks.tauriInvoke.mockImplementation(sim.invoke)
    const makeClaimKey = async (label: string) => {
      const prep = await preparePendingDeviceIdentity(label)
      await discardPendingDeviceIdentity(prep!.deviceKeyId)
      const mac = await computeQrCertReqMac(qrSecret, {
        qrToken,
        devicePubKey: prep!.devicePubKey,
        deviceLabel: label,
      })
      return { ...prep!, reqMac: mac }
    }
    const failKey = await makeClaimKey("Safari on iPhone")
    const failedRes = await approveWithQrDeviceCert({
      qrToken,
      qrSecret,
      devicePubKey: failKey.devicePubKey,
      deviceLabel: "Safari on iPhone",
      reqMac: failKey.reqMac,
      sendDecision: async () => ({ ok: false, approved: false }),
      isAborted: () => false,
    })
    expect(failedRes).toEqual({ ok: false, approved: false })
    expect(sim.committed).toHaveLength(0)
    expect(sim.staged.size).toBe(0)
    expect(sim.revoked.has(failKey.deviceKeyId)).toBe(true)

    // Decision throws -> discard revokes staged device, error propagated, 0 ghost devices
    const throwKey = await makeClaimKey("Safari on iPhone")
    await expect(
      approveWithQrDeviceCert({
        qrToken,
        qrSecret,
        devicePubKey: throwKey.devicePubKey,
        deviceLabel: "Safari on iPhone",
        reqMac: throwKey.reqMac,
        sendDecision: async () => { throw new Error("network_boom") },
        isAborted: () => false,
      }),
    ).rejects.toThrow("network_boom")
    expect(sim.committed).toHaveLength(0)
    expect(sim.staged.size).toBe(0)
    expect(sim.revoked.has(throwKey.deviceKeyId)).toBe(true)

    // Aborted after stage -> discard revokes staged device, sendDecision never called
    const abortKey = await makeClaimKey("Safari on iPhone")
    let aborted = false
    const sendSpy = vi.fn(async () => ({ ok: true, approved: true }))
    mocks.tauriInvoke.mockImplementation(async (cmd: string, args?: Record<string, unknown>) => {
      const res = await sim.invoke(cmd, args)
      if (cmd === "owner_auth_stage_qr_device") aborted = true
      return res
    })
    expect(await approveWithQrDeviceCert({
      qrToken,
      qrSecret,
      devicePubKey: abortKey.devicePubKey,
      deviceLabel: "Safari on iPhone",
      reqMac: abortKey.reqMac,
      sendDecision: sendSpy,
      isAborted: () => aborted,
    })).toBeNull()
    expect(sendSpy).not.toHaveBeenCalled()
    expect(sim.committed).toHaveLength(0)
    expect(sim.staged.size).toBe(0)
    expect(sim.revoked.has(abortKey.deviceKeyId)).toBe(true)

    // P1-2: If dialog closes (isAborted -> true) AFTER sendDecision approves, Desktop MUST STILL commit!
    const okKey = await makeClaimKey("Safari on iPhone")
    mocks.tauriInvoke.mockImplementation(sim.invoke)
    let abortedMidDecision = false
    const midRes = await approveWithQrDeviceCert({
      qrToken,
      qrSecret,
      devicePubKey: okKey.devicePubKey,
      deviceLabel: "Safari on iPhone",
      reqMac: okKey.reqMac,
      sendDecision: async () => {
        abortedMidDecision = true
        return { ok: true, approved: true }
      },
      isAborted: () => abortedMidDecision,
    })
    expect(midRes).toEqual({ ok: true, approved: true })
    expect(sim.committed).toHaveLength(1)
    expect(sim.staged.size).toBe(0)

    // P1-1: commitQrDeviceOnDesktop throwing or returning false never throws out of approveWithQrDeviceCert
    mocks.tauriInvoke.mockImplementation(async (cmd: string, args?: Record<string, unknown>) => {
      if (cmd === "owner_auth_commit_qr_device") throw new Error("capacity_exceeded")
      return sim.invoke(cmd, args)
    })
    const commitErrRes = await approveWithQrDeviceCert({
      qrToken,
      qrSecret,
      devicePubKey: okKey.devicePubKey,
      deviceLabel: "Safari on iPhone",
      reqMac: okKey.reqMac,
      sendDecision: async () => ({ ok: true, approved: true }),
      isAborted: () => false,
    })
    expect(commitErrRes).toEqual({ ok: true, approved: true })
    expect(mocks.trackAnalyticsEvent).toHaveBeenCalledWith(
      expect.objectContaining({
        name: "owner_auth.qr_cert_issue",
        outcome: "error",
        errorCode: "desktop_commit_failed",
      }),
    )

    mocks.tauriInvoke.mockImplementation(async (cmd: string, args?: Record<string, unknown>) => {
      if (cmd === "owner_auth_commit_qr_device") return { committed: false }
      return sim.invoke(cmd, args)
    })
    expect(await approveWithQrDeviceCert({
      qrToken,
      qrSecret,
      devicePubKey: okKey.devicePubKey,
      deviceLabel: "Safari on iPhone",
      reqMac: okKey.reqMac,
      sendDecision: async () => ({ ok: true, approved: true }),
      isAborted: () => false,
    })).toEqual({ ok: true, approved: true })

    // P1-3: 400 temporarily_unavailable on cert-bearing /decision revokes staged device & retries once without bundle
    sim.staged.clear()
    mocks.tauriInvoke.mockImplementation(sim.invoke)
    const fallbackKey = await makeClaimKey("Safari on iPhone")
    const fallbackBundles: unknown[] = []
    const fallbackRes = await approveWithQrDeviceCert({
      qrToken,
      qrSecret,
      devicePubKey: fallbackKey.devicePubKey,
      deviceLabel: "Safari on iPhone",
      reqMac: fallbackKey.reqMac,
      sendDecision: async (bundle) => {
        fallbackBundles.push(bundle)
        if (bundle) return { ok: false, approved: false, status: 400, code: "temporarily_unavailable" }
        return { ok: true, approved: true, status: 200 }
      },
      isAborted: () => false,
    })
    expect(fallbackRes).toEqual({ ok: true, approved: true, status: 200 })
    expect(fallbackBundles).toHaveLength(2)
    expect(fallbackBundles[0]).toBeDefined()
    expect(fallbackBundles[1]).toBeUndefined()
    expect(sim.staged.size).toBe(0)
    expect(sim.committed).toHaveLength(1)
    expect(sim.revoked.has(fallbackKey.deviceKeyId)).toBe(true)
    expect(mocks.trackAnalyticsEvent).toHaveBeenCalledWith(
      expect.objectContaining({
        name: "owner_auth.qr_cert_issue",
        outcome: "error",
        errorCode: "api_schema_fallback",
      }),
    )

    // P1-3: Bounded single retry stops if aborted before fallback retry
    const abort400Key = await makeClaimKey("Safari on iPhone")
    let abortedOn400 = false
    const abortedFallbackSpy = vi.fn(async () => {
      abortedOn400 = true
      return { ok: false, approved: false, status: 400, code: "temporarily_unavailable" }
    })
    expect(await approveWithQrDeviceCert({
      qrToken,
      qrSecret,
      devicePubKey: abort400Key.devicePubKey,
      deviceLabel: "Safari on iPhone",
      reqMac: abort400Key.reqMac,
      sendDecision: abortedFallbackSpy,
      isAborted: () => abortedOn400,
    })).toBeNull()
    expect(abortedFallbackSpy).toHaveBeenCalledTimes(1)
    expect(sim.staged.size).toBe(0)
    expect(sim.revoked.has(abort400Key.deviceKeyId)).toBe(true)
  })

  it("gracefully degrades for non-primary/cancelled/error/no-secret/IDB and detects labels", async () => {
    const ownerUserId = "owner_fallback"
    const root = await createOwnerKeyFixture(ownerUserId)
    const qrToken = "F".repeat(43)
    const qrSecret = "K".repeat(43)
    const fallbackReqMac = await computeQrCertReqMac(qrSecret, {
      qrToken,
      devicePubKey: root.pubKey,
      deviceLabel: "Chrome on Mac",
    })

    // P0-1 rollout gate defaults to false and enables only when NEXT_PUBLIC_ALOOK_QR_CERT_HANDOFF === "1"
    expect(isMobileHandoffQrCertEmitEnabled()).toBe(false)
    vi.stubEnv("NEXT_PUBLIC_ALOOK_QR_CERT_HANDOFF", "0")
    expect(isMobileHandoffQrCertEmitEnabled()).toBe(false)
    vi.stubEnv("NEXT_PUBLIC_ALOOK_QR_CERT_HANDOFF", "1")
    expect(isMobileHandoffQrCertEmitEnabled()).toBe(true)

    // Without qrSecret (e.g. 6-digit manual code), prepareForwardQrClaimCert returns null
    expect(await prepareForwardQrClaimCert(qrToken, undefined)).toBeNull()
    expect(await prepareForwardQrClaimCert(qrToken, "short")).toBeNull()

    // Non-desktop -> createPrimaryDesktopQrSecret returns null
    expect(await createPrimaryDesktopQrSecret()).toBeNull()

    // Secondary desktop / protection off -> returns null & skips Rust stage
    mocks.isTauri.mockReturnValue(true)
    mocks.isDesktop.mockReturnValue(true)
    mocks.tauriInvoke.mockResolvedValueOnce(null)
    expect(await createPrimaryDesktopQrSecret()).toBeNull()
    mocks.tauriInvoke.mockResolvedValueOnce(root.makeDesktopState([], 0, { isPrimary: false }))
    expect(await createPrimaryDesktopQrSecret()).toBeNull()
    setDesktopRole(ownerUserId, "secondary_desktop")
    mocks.tauriInvoke.mockResolvedValueOnce(root.makeDesktopState([], 1, { isPrimary: true }))
    expect(await createPrimaryDesktopQrSecret()).toBeNull()
    setDesktopRole(ownerUserId, "main_computer")

    // User cancels OS dialog -> emits cancelled, still runs sendDecision(undefined)
    mocks.tauriInvoke
      .mockResolvedValueOnce(root.makeDesktopState([], 1, { isPrimary: true }))
      .mockResolvedValueOnce({ status: "cancelled" })
    const sentBundles: unknown[] = []
    await approveWithQrDeviceCert({
      qrToken,
      qrSecret,
      devicePubKey: root.pubKey,
      deviceLabel: "Chrome on Mac",
      reqMac: fallbackReqMac,
      sendDecision: async (b) => {
        sentBundles.push(b)
        return { ok: true, approved: true }
      },
      isAborted: () => false,
    })
    expect(sentBundles).toEqual([undefined])
    expect(mocks.trackAnalyticsEvent).toHaveBeenCalledWith(
      expect.objectContaining({ name: "owner_auth.qr_cert_issue", outcome: "cancelled" }),
    )

    // Numeric errorCode (P2-1d) is sanitized to desktop_issue_failed
    mocks.tauriInvoke
      .mockResolvedValueOnce(root.makeDesktopState([], 1, { isPrimary: true }))
      .mockRejectedValueOnce(new Error("12345"))
    await approveWithQrDeviceCert({
      qrToken,
      qrSecret,
      devicePubKey: root.pubKey,
      deviceLabel: "Chrome on Mac",
      reqMac: fallbackReqMac,
      sendDecision: async () => ({ ok: true, approved: true }),
      isAborted: () => false,
    })
    expect(mocks.trackAnalyticsEvent).toHaveBeenCalledWith(
      expect.objectContaining({
        name: "owner_auth.qr_cert_issue",
        outcome: "error",
        errorCode: "desktop_issue_failed",
      }),
    )

    // Post-stage throw (e.g. stage returns staged without cert) discards staged entry cleanly
    const discardCalls: string[] = []
    mocks.tauriInvoke.mockImplementation(async (cmd: string, args?: Record<string, unknown>) => {
      if (cmd === "owner_auth_get_state") return root.makeDesktopState([], 1, { isPrimary: true })
      if (cmd === "owner_auth_stage_qr_device") {
        return { status: "staged", stageId: "stage_bad_cert_0123", ownerRootPubKey: root.pubKey, cert: null }
      }
      if (cmd === "owner_auth_discard_qr_device") {
        discardCalls.push((args as { stageId: string }).stageId)
        return { status: "discarded", discarded: true }
      }
      return null
    })
    await approveWithQrDeviceCert({
      qrToken,
      qrSecret,
      devicePubKey: root.pubKey,
      deviceLabel: "Chrome on Mac",
      reqMac: fallbackReqMac,
      sendDecision: async () => ({ ok: true, approved: true }),
      isAborted: () => false,
    })
    expect(discardCalls).toEqual(["stage_bad_cert_0123"])

    // IDB without openCursor skips stale pruning cleanly
    resetDeviceAuthForTest()
    const noCursorStores = new Map<string, Map<string, unknown>>()
    vi.stubGlobal("indexedDB", {
      open: () => {
        const req: { result?: unknown; onupgradeneeded?: () => void; onsuccess?: () => void } = {}
        const db = {
          objectStoreNames: { contains: (s: string) => noCursorStores.has(s) },
          createObjectStore: (s: string) => { noCursorStores.set(s, new Map()) },
          close: () => {},
          onclose: null,
          onversionchange: null,
          transaction: (storeName: string) => {
            const map = noCursorStores.get(storeName) ?? new Map<string, unknown>()
            noCursorStores.set(storeName, map)
            const tx: { oncomplete?: () => void; objectStore: () => unknown } = {
              objectStore: () => ({
                put: (v: unknown, k: string) => {
                  map.set(k, v)
                  queueMicrotask(() => tx.oncomplete?.())
                },
              }),
            }
            return tx
          },
        }
        queueMicrotask(() => {
          req.result = db
          req.onupgradeneeded?.()
          req.onsuccess?.()
        })
        return req
      },
    })
    expect(await preparePendingDeviceIdentity("No Cursor Browser")).not.toBeNull()
    await new Promise((r) => setTimeout(r, 0))

    // Missing bundle / broken IndexedDB degrade cleanly
    expect(await persistQrDeviceCertBundle({
      bundle: undefined,
      sessionUserId: ownerUserId,
      qrSecret,
      qrToken,
      deviceKeyId: undefined,
      devicePubKey: root.pubKey,
    })).toBe(false)

    vi.stubGlobal("indexedDB", undefined)
    expect(await prepareForwardQrClaimCert(qrToken, qrSecret)).toBeNull()

    resetDeviceAuthForTest()
    vi.stubGlobal("indexedDB", {
      open: () => {
        const req: { error?: unknown; onerror?: () => void } = {}
        queueMicrotask(() => {
          req.error = new Error("idb_boom")
          req.onerror?.()
        })
        return req
      },
    })
    expect(await prepareForwardQrClaimCert(qrToken, qrSecret)).toBeNull()
    const validCert = await root.issueCert({ devicePubKey: root.pubKey, deviceKeyId: root.keyId })
    const validRespMac = await computeQrCertRespMac(qrSecret, {
      qrToken,
      ownerRootPubKey: root.pubKey,
      ownerUserId,
      devicePubKey: root.pubKey,
      minRevocationRev: 0,
    })
    expect(await persistQrDeviceCertBundle({
      bundle: { cert: validCert, ownerRootPubKey: root.pubKey, respMac: validRespMac },
      sessionUserId: ownerUserId,
      qrSecret,
      qrToken,
      deviceKeyId: root.keyId,
      devicePubKey: root.pubKey,
    })).toBe(false)
    expect(mocks.trackAnalyticsEvent).toHaveBeenCalledWith(
      expect.objectContaining({ name: "owner_auth.qr_cert_persist", outcome: "error", errorCode: "persist_failed" }),
    )

    // Device label detection across Desktop / Mobile / Web browsers
    const cases: Array<{ tauri: boolean; desktop: boolean; mobile: boolean; ua: string; expected: string }> = [
      { tauri: true, desktop: true, mobile: false, ua: "Macintosh", expected: "Alook Desktop (Mac)" },
      { tauri: true, desktop: true, mobile: false, ua: "Windows NT", expected: "Alook Desktop (Windows)" },
      { tauri: true, desktop: true, mobile: false, ua: "X11; Linux", expected: "Alook Desktop (Linux)" },
      { tauri: true, desktop: true, mobile: false, ua: "Custom", expected: "Alook Desktop" },
      { tauri: true, desktop: false, mobile: true, ua: "iPad", expected: "Alook (iPad)" },
      { tauri: true, desktop: false, mobile: true, ua: "iPhone", expected: "Alook (iPhone)" },
      { tauri: true, desktop: false, mobile: true, ua: "Android", expected: "Alook (Android)" },
      { tauri: true, desktop: false, mobile: true, ua: "Other", expected: "Alook Mobile" },
      { tauri: false, desktop: false, mobile: false, ua: "Edg/120 Windows", expected: "Edge on Windows" },
      { tauri: false, desktop: false, mobile: false, ua: "Firefox/120 Linux", expected: "Firefox on Linux" },
      { tauri: false, desktop: false, mobile: false, ua: "Chrome/120 Mac OS", expected: "Chrome on Mac" },
      { tauri: false, desktop: false, mobile: false, ua: "", expected: "Browser" },
    ]
    for (const c of cases) {
      mocks.isTauri.mockReturnValue(c.tauri)
      mocks.isDesktop.mockReturnValue(c.desktop)
      mocks.isMobile.mockReturnValue(c.mobile)
      vi.stubGlobal("navigator", { userAgent: c.ua })
      expect(detectQrDeviceLabel()).toBe(c.expected)
    }
  })

  it("syncs bumped CRL to cloud when discardQrDeviceOnDesktop revokes a failed QR approval", async () => {
    const ownerUserId = "owner_discard_sync"
    const root = await createOwnerKeyFixture(ownerUserId)
    const sim = createDesktopStageSimulator(root, ownerUserId)
    const qrToken = "D".repeat(43)
    const qrSecret = "E".repeat(43)
    mocks.isTauri.mockReturnValue(true)
    mocks.isDesktop.mockReturnValue(true)
    mocks.tauriInvoke.mockImplementation(sim.invoke)

    const p400 = await preparePendingDeviceIdentity("iPhone 400")
    const reqMac400 = await computeQrCertReqMac(qrSecret, {
      qrToken,
      devicePubKey: p400!.devicePubKey,
      deviceLabel: "iPhone 400",
    })
    mocks.putOwnerSecurityInventory.mockClear()
    const fallbackRes = await approveWithQrDeviceCert({
      qrToken,
      qrSecret,
      devicePubKey: p400!.devicePubKey,
      deviceLabel: "iPhone 400",
      reqMac: reqMac400,
      sendDecision: async (bundle) =>
        bundle
          ? { ok: false, approved: false, status: 400, code: "temporarily_unavailable" }
          : { ok: true, approved: true, status: 200 },
      isAborted: () => false,
    })
    expect(fallbackRes).toEqual({ ok: true, approved: true, status: 200 })
    await vi.waitFor(() => {
      expect(mocks.putOwnerSecurityInventory).toHaveBeenCalledWith(
        expect.objectContaining({
          revocationRev: 3,
          revocationList: expect.objectContaining({
            rev: 3,
            revokedKeyIds: expect.arrayContaining([p400!.deviceKeyId]),
          }),
          trustedDevices: [],
        }),
      )
    })

    const p500 = await preparePendingDeviceIdentity("iPhone 500")
    const reqMac500 = await computeQrCertReqMac(qrSecret, {
      qrToken,
      devicePubKey: p500!.devicePubKey,
      deviceLabel: "iPhone 500",
    })
    mocks.putOwnerSecurityInventory.mockClear()
    const fail500Res = await approveWithQrDeviceCert({
      qrToken,
      qrSecret,
      devicePubKey: p500!.devicePubKey,
      deviceLabel: "iPhone 500",
      reqMac: reqMac500,
      sendDecision: async () => ({ ok: false, approved: false, status: 500 }),
      isAborted: () => false,
    })
    expect(fail500Res).toEqual({ ok: false, approved: false, status: 500 })
    await vi.waitFor(() => {
      expect(mocks.putOwnerSecurityInventory).toHaveBeenCalledWith(
        expect.objectContaining({
          revocationRev: 4,
          revocationList: expect.objectContaining({
            rev: 4,
            revokedKeyIds: expect.arrayContaining([p400!.deviceKeyId, p500!.deviceKeyId]),
          }),
          trustedDevices: [],
        }),
      )
    })

    // When discard returns false (nothing revoked) or rejects, cloud inventory sync is skipped cleanly.
    const pNoop = await preparePendingDeviceIdentity("iPhone Noop")
    const reqMacNoop = await computeQrCertReqMac(qrSecret, {
      qrToken,
      devicePubKey: pNoop!.devicePubKey,
      deviceLabel: "iPhone Noop",
    })
    mocks.putOwnerSecurityInventory.mockClear()
    mocks.tauriInvoke.mockImplementation(async (cmd: string, args?: Record<string, unknown>) => {
      if (cmd === "owner_auth_discard_qr_device") return { discarded: false }
      return sim.invoke(cmd, args)
    })
    await approveWithQrDeviceCert({
      qrToken,
      qrSecret,
      devicePubKey: pNoop!.devicePubKey,
      deviceLabel: "iPhone Noop",
      reqMac: reqMacNoop,
      sendDecision: async () => ({ ok: false, approved: false, status: 500 }),
      isAborted: () => false,
    })
    await new Promise((r) => setTimeout(r, 10))
    expect(mocks.putOwnerSecurityInventory).not.toHaveBeenCalled()

    const pErr = await preparePendingDeviceIdentity("iPhone Discard Err")
    const reqMacErr = await computeQrCertReqMac(qrSecret, {
      qrToken,
      devicePubKey: pErr!.devicePubKey,
      deviceLabel: "iPhone Discard Err",
    })
    mocks.tauriInvoke.mockImplementation(async (cmd: string, args?: Record<string, unknown>) => {
      if (cmd === "owner_auth_discard_qr_device") throw new Error("discard_ipc_boom")
      return sim.invoke(cmd, args)
    })
    mocks.trackAnalyticsEvent.mockImplementationOnce(() => { throw new Error("telemetry_boom") })
    await approveWithQrDeviceCert({
      qrToken,
      qrSecret,
      devicePubKey: pErr!.devicePubKey,
      deviceLabel: "iPhone Discard Err",
      reqMac: reqMacErr,
      sendDecision: async () => ({ ok: false, approved: false, status: 500 }),
      isAborted: () => false,
    })
    await new Promise((r) => setTimeout(r, 10))
    expect(mocks.putOwnerSecurityInventory).not.toHaveBeenCalled()
  })
})
