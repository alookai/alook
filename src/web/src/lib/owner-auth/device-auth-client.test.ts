import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import {
  OWNER_ALL_DELEGATABLE_SCOPES,
  OWNER_AUTH_CERT_DOMAIN,
  OWNER_AUTH_MSG_DOMAIN,
  OWNER_DEVICE_CERT_MAX_TTL_MS,
  OWNER_DEVICE_MAX_LIFETIME_MS,
  base64UrlToBytes,
  buildOwnerSigningInput,
  buildSpake2PairingContext,
  bytesToBase64Url,
  computeOwnerKeyId,
  computePairingConfirmA,
  computePairingConfirmB,
  deriveSpake2PasswordScalar,
  verifyEd25519Signature,
  type OwnerCertAllowedScopes,
  type OwnerDeviceCert,
  type OwnerDeviceWsFrame,
} from "@alook/shared/owner-auth"
const analyticsMock = vi.hoisted(() => ({ trackAnalyticsEvent: vi.fn() }))

vi.mock("@/lib/analytics-foundation", () => ({
  trackAnalyticsEvent: (event: Record<string, unknown>) => analyticsMock.trackAnalyticsEvent(event),
}))

import { notifyAccountStorageReset } from "@/lib/account-storage-reset"
import {
  OWNER_DEVICE_CERT_HINT_PREFIX,
  clearDesktopOwnerAuthCaches,
  hasAuthorizedDeviceCertHint,
  onOwnerAuthRequired,
  rememberActiveOwnerUserId,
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
  signEnvelopeWithDeviceCert,
  type DeviceApprovalHandle,
  type DeviceApprovalOutcome,
  type DeviceChallengeInfo,
  type SilentRenewOutcome,
  type StoredDeviceAuthSummary,
} from "./device-auth"
import type {
  DesktopFinishPairingResult,
  DesktopOwnerStateSnapshot,
  DesktopRenewDeviceCertResult,
  DesktopRevokeDeviceResult,
  DesktopStartPairingResult,
  DesktopTrustedDeviceRecord,
  OwnerPublicKeyInfo,
  OwnerTrustBootstrapResult,
  OwnerTrustRebindResult,
} from "./owner-signer"

function installMemoryIndexedDB() {
  const stores = new Map<string, Map<string, unknown>>()
  let openCount = 0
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
  const fakeIdb = {
    open: (_name: string, _version?: number) => {
      openCount += 1
      const req: {
        result?: unknown
        error?: unknown
        onupgradeneeded?: () => void
        onsuccess?: () => void
        onerror?: () => void
      } = {}
      const db = {
        objectStoreNames: { contains: (s: string) => stores.has(s) },
        createObjectStore: (s: string) => { if (!stores.has(s)) stores.set(s, new Map()) },
        deleteObjectStore: (s: string) => { stores.delete(s) },
        close: () => {},
        onclose: null as (() => void) | null,
        onversionchange: null as (() => void) | null,
        transaction: (storeName: string) => {
          const map = stores.get(storeName) ?? new Map<string, unknown>()
          stores.set(storeName, map)
          const tx: { oncomplete?: () => void; onerror?: () => void; objectStore: () => unknown } = {
            objectStore: () => ({
              get: (k: string) => makeReq(() => map.get(k)),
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
  }
  vi.stubGlobal("indexedDB", fakeIdb)
  return { stores, getOpenCount: () => openCount }
}

async function generateRootKey() {
  const kp = await crypto.subtle.generateKey("Ed25519", false, ["sign", "verify"]) as CryptoKeyPair
  const rawPub = new Uint8Array(await crypto.subtle.exportKey("raw", kp.publicKey))
  return {
    privateKey: kp.privateKey,
    pubKey: bytesToBase64Url(rawPub),
    keyId: await computeOwnerKeyId(rawPub),
  }
}

async function signRaw(key: CryptoKey, input: string): Promise<string> {
  return bytesToBase64Url(new Uint8Array(await crypto.subtle.sign("Ed25519", key, new TextEncoder().encode(input))))
}

const P256_P = 0xffffffff00000001000000000000000000000000ffffffffffffffffffffffffn
const P256_N = 0xffffffff00000000ffffffffffffffffbce6faada7179e84f3b9cac2fc632551n
const P256_G: [bigint, bigint] = [
  0x6b17d1f2e12c4247f8bce6e563a440f277037d812deb33a0f4a13945d898c296n,
  0x4fe342e2fe1a7f9b8ee7eb4a7c0f9e162bce33576b315ececbb6406837bf51f5n,
]
const P256_M: [bigint, bigint] = [
  0x886e2f97ace46e55ba9dd7242579f2993b64e16ef3dcab95afd497333d8fa12fn,
  0x5ff355163e43ce224e0b0e65ff02ac8e5c7be09419c785e0ca547d55a12e2d20n,
]
const P256_N_PT: [bigint, bigint] = [
  0xd8bbd6c639c62937b04d997f38c3770719c629d7014d49a24b4f98baa1292b49n,
  0x07d60aa6bfade45008a636337f5168c64d9bd36034808cd564490b1e656edbe7n,
]
const modP = (a: bigint) => ((a % P256_P) + P256_P) % P256_P
const invP = (a: bigint) => {
  let r = 1n
  let b = modP(a)
  let e = P256_P - 2n
  while (e > 0n) {
    if (e & 1n) r = (r * b) % P256_P
    b = (b * b) % P256_P
    e >>= 1n
  }
  return r
}
const addPt = (a: [bigint, bigint] | null, b: [bigint, bigint] | null): [bigint, bigint] | null => {
  if (!a) return b
  if (!b) return a
  if (a[0] === b[0]) {
    if (modP(a[1] + b[1]) === 0n) return null
    const l = modP((3n * a[0] * a[0] - 3n) * invP(2n * a[1]))
    const x = modP(l * l - 2n * a[0])
    return [x, modP(l * (a[0] - x) - a[1])]
  }
  const l = modP((b[1] - a[1]) * invP(b[0] - a[0]))
  const x = modP(l * l - a[0] - b[0])
  return [x, modP(l * (a[0] - x) - a[1])]
}
const mulPt = (k: bigint, pt: [bigint, bigint]): [bigint, bigint] => {
  let r: [bigint, bigint] | null = null
  let cur: [bigint, bigint] | null = pt
  let s = ((k % P256_N) + P256_N) % P256_N
  while (s > 0n) {
    if (s & 1n) r = addPt(r, cur)
    cur = addPt(cur, cur)
    s >>= 1n
  }
  return r!
}
const encPt = ([x, y]: [bigint, bigint]): Uint8Array => {
  const out = new Uint8Array(65)
  out[0] = 0x04
  for (let i = 31; i >= 0; i -= 1) {
    out[1 + i] = Number((x >> BigInt((31 - i) * 8)) & 0xffn)
    out[33 + i] = Number((y >> BigInt((31 - i) * 8)) & 0xffn)
  }
  return out
}
const decPt = (b: Uint8Array): [bigint, bigint] => {
  let x = 0n
  let y = 0n
  for (let i = 0; i < 32; i += 1) {
    x = (x << 8n) | BigInt(b[1 + i]!)
    y = (y << 8n) | BigInt(b[33 + i]!)
  }
  return [x, y]
}
const toBE32 = (n: bigint): Uint8Array => {
  const out = new Uint8Array(32)
  for (let i = 31; i >= 0; i -= 1) out[i] = Number((n >> BigInt((31 - i) * 8)) & 0xffn)
  return out
}
const u64le = (n: number): Uint8Array => {
  const out = new Uint8Array(8)
  new DataView(out.buffer).setUint32(0, n, true)
  return out
}
const cat = (...parts: Uint8Array[]): Uint8Array<ArrayBuffer> => {
  const out = new Uint8Array(parts.reduce((s, p) => s + p.length, 0))
  let o = 0
  for (const p of parts) {
    out.set(p, o)
    o += p.length
  }
  return out
}
const beToBigInt = (b: Uint8Array): bigint => {
  let n = 0n
  for (const byte of b) n = (n << 8n) | BigInt(byte)
  return n
}
function spake2StartA(wBytes: Uint8Array) {
  const w = beToBigInt(wBytes) % P256_N
  const x = 0x123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdefn % (P256_N - 1n) + 1n
  return { x, pA: encPt(addPt(mulPt(x, P256_G), mulPt(w, P256_M))!) }
}
async function spake2FinishA(opts: {
  x: bigint; w: Uint8Array; pA: Uint8Array; pB: Uint8Array; idA: Uint8Array; idB: Uint8Array; aad: Uint8Array
}) {
  const w = beToBigInt(opts.w) % P256_N
  const pB = decPt(opts.pB)
  const wN = mulPt(w, P256_N_PT)
  const K = encPt(mulPt(opts.x, addPt(pB, [wN[0], modP(-wN[1])])!))
  const wB = toBE32(w)
  const tt = cat(
    u64le(opts.idA.length), opts.idA, u64le(opts.idB.length), opts.idB,
    u64le(opts.pA.length), opts.pA, u64le(opts.pB.length), opts.pB, u64le(K.length), K, u64le(wB.length), wB,
  )
  const hash = new Uint8Array(await crypto.subtle.digest("SHA-256", tt))
  const hkdf = await crypto.subtle.importKey("raw", hash.slice(16), "HKDF", false, ["deriveBits"])
  const info = cat(new TextEncoder().encode("ConfirmationKeys"), opts.aad)
  const okm = new Uint8Array(await crypto.subtle.deriveBits(
    { name: "HKDF", hash: "SHA-256", salt: new Uint8Array(0), info }, hkdf, 256,
  ))
  return { KcA: okm.slice(0, 16), KcB: okm.slice(16, 32) }
}

async function issueCert(
  root: Awaited<ReturnType<typeof generateRootKey>>,
  opts: {
    ownerUserId: string
    devicePubKey: string
    deviceKeyId: string
    allowedScopes?: OwnerCertAllowedScopes
    issuedAt?: number
    expiresAt?: number
    enrolledAt?: number
    maxLifetimeExp?: number
  },
): Promise<OwnerDeviceCert> {
  const now = opts.issuedAt ?? Date.now()
  const enrolledAt = opts.enrolledAt ?? now
  const base = {
    v: 1 as const,
    ownerUserId: opts.ownerUserId,
    deviceKeyId: opts.deviceKeyId,
    devicePubKey: opts.devicePubKey,
    deviceLabel: "Safari Mobile",
    allowedScopes: opts.allowedScopes ?? OWNER_ALL_DELEGATABLE_SCOPES,
    issuedAt: now,
    expiresAt: opts.expiresAt ?? now + OWNER_DEVICE_CERT_MAX_TTL_MS,
    enrolledAt,
    maxLifetimeExp: opts.maxLifetimeExp ?? enrolledAt + OWNER_DEVICE_MAX_LIFETIME_MS,
    issuerKeyId: root.keyId,
  }
  return {
    ...base,
    issuerSig: await signRaw(root.privateKey, buildOwnerSigningInput(OWNER_AUTH_CERT_DOMAIN, base)),
  }
}

describe("device-auth V10 (RFC 9382 SPAKE2-P256 Apple 2FA, IDB isolation, <1ms hot path)", () => {
  let idb: ReturnType<typeof installMemoryIndexedDB>

  beforeEach(() => {
    idb = installMemoryIndexedDB()
    analyticsMock.trackAnalyticsEvent.mockReset()
    resetDeviceAuthForTest()
  })

  afterEach(() => {
    resetDeviceAuthForTest()
    vi.unstubAllGlobals()
  })

  it("completes RFC 9382 SPAKE2-P256 pairing with wrong-code retry, verifies confirmA, and signs <1ms", async () => {
    expect(await isWebCryptoEd25519Supported()).toBe(true)
    expect(OWNER_DEVICE_CERT_HINT_PREFIX).toBe("alook:owner-device-cert-present:")
    const root = await generateRootKey()
    rememberActiveOwnerUserId("u_alice")

    const sent: OwnerDeviceWsFrame[] = []
    let challengeCalls = 0
    const wrongCodes: number[] = []
    const handle = requestDeviceApproval((f) => sent.push(f), {
      deviceLabel: "Safari Mobile",
      ownerUserId: "u_alice",
      onChallenge: () => { challengeCalls += 1 },
      onWrongCode: (left) => { wrongCodes.push(left) },
    })

    await vi.waitFor(() => expect(sent.length).toBe(1))
    const reqFrame = sent[0]!
    if (reqFrame.type !== "owner_device:request") throw new Error("expected request")
    expect(reqFrame.kind).toBe("pair")

    const realCode = "482917"
    const w = await deriveSpake2PasswordScalar(realCode, reqFrame.requestId, "u_alice")
    const ctx = buildSpake2PairingContext({
      ownerUserId: "u_alice", rootKeyId: root.keyId, requestId: reqFrame.requestId,
    })
    const deskStart = spake2StartA(w)
    const challengeFrame: OwnerDeviceWsFrame = {
      type: "owner_device:challenge",
      requestId: reqFrame.requestId,
      ownerRootPubKey: root.pubKey,
      rootKeyId: root.keyId,
      pakeA: bytesToBase64Url(deskStart.pA),
      desktopLabel: "MacBook Pro",
    }
    await handleOwnerDeviceWsFrame(challengeFrame)
    // Duplicate challenge is ignored
    await handleOwnerDeviceWsFrame({ ...challengeFrame, pakeA: "Z".repeat(87) })
    expect(challengeCalls).toBe(1)

    // Wrong code attempt + V16 P2-3 concurrent submitCode re-entrancy guard -> emits only ONE submit!
    await Promise.all([handle.submitCode("000000"), handle.submitCode("000000")])
    expect(sent.length).toBe(2)
    await handleOwnerDeviceWsFrame({
      type: "owner_device:reject",
      requestId: reqFrame.requestId,
      reason: "wrong_code",
      attemptsLeft: 2,
    })
    expect(wrongCodes).toEqual([2])

    // Correct code attempt -> SPAKE2 keys match -> confirmB & confirmA verify!
    await handle.submitCode(realCode)
    expect(sent.length).toBe(3)
    const submit = sent[2]!
    if (submit.type !== "owner_device:submit") throw new Error("expected submit")
    const deskKeys = await spake2FinishA({
      x: deskStart.x, w, pA: deskStart.pA, pB: base64UrlToBytes(submit.pakeB)!, ...ctx,
    })
    expect(submit.confirmB).toBe(await computePairingConfirmB(deskKeys.KcB, {
      requestId: reqFrame.requestId, devicePubKey: submit.devicePubKey, deviceLabel: submit.deviceLabel,
    }))
    const confirmA = await computePairingConfirmA(deskKeys.KcA, {
      requestId: reqFrame.requestId, devicePubKey: submit.devicePubKey, rootKeyId: root.keyId,
    })
    const cert = await issueCert(root, {
      ownerUserId: "u_alice",
      devicePubKey: submit.devicePubKey,
      deviceKeyId: submit.deviceKeyId,
    })
    await handleOwnerDeviceWsFrame({
      type: "owner_device:approve",
      requestId: reqFrame.requestId,
      ownerRootPubKey: root.pubKey,
      cert,
      minRevocationRev: 2,
      confirmA,
    })
    const outcome = await handle.promise
    expect(outcome.minRevocationRev).toBe(2)
    expect(hasAuthorizedDeviceCertHint("u_alice")).toBe(true)
    expect((await getStoredDeviceAuth("u_alice"))?.cert?.deviceKeyId).toBe(submit.deviceKeyId)
    expect(idb.getOpenCount()).toBe(1)

    const msgPayload = {
      type: "message:send",
      conversationRef: "/Alook#5620/general",
      senderUserId: "u_alice",
      clientMsgId: "m1",
      textHash: "0".repeat(64),
      attachmentIds: [],
      replyToRef: null,
    }
    const samples: number[] = []
    let lastMsg = null
    for (let i = 0; i < 15; i += 1) {
      const t0 = performance.now()
      lastMsg = await signEnvelopeWithDeviceCert({
        ownerUserId: "u_alice",
        scope: "message:send",
        payload: msgPayload,
      })
      samples.push(performance.now() - t0)
    }
    samples.sort((a, b) => a - b)
    expect(samples[Math.floor(samples.length / 2)]!).toBeLessThan(1.0)
    expect(lastMsg?.exp).toBeUndefined()
    const verifyIn = buildOwnerSigningInput(OWNER_AUTH_MSG_DOMAIN, {
      v: 1,
      keyId: lastMsg!.keyId,
      ownerUserId: lastMsg!.ownerUserId,
      scope: lastMsg!.scope,
      nonce: lastMsg!.nonce,
      iat: lastMsg!.iat,
      payloadHash: lastMsg!.payloadHash,
      minRevocationRev: lastMsg!.minRevocationRev,
    })
    expect(await verifyEd25519Signature(submit.devicePubKey, verifyIn, lastMsg!.sig)).toBe(true)
  })

  it("rejects tampered confirmA, purges IDB cert on revoked silent renew, and wipes on storage reset", async () => {
    const root = await generateRootKey()
    rememberActiveOwnerUserId("u_alice")
    const sent: OwnerDeviceWsFrame[] = []

    // Tampered confirmA fails closed
    const badHandle = requestDeviceApproval((f) => sent.push(f), { deviceLabel: "iPad", ownerUserId: "u_alice" })
    await vi.waitFor(() => expect(sent.length).toBe(1))
    const badW = await deriveSpake2PasswordScalar("123456", badHandle.requestId, "u_alice")
    const badStart = spake2StartA(badW)
    await handleOwnerDeviceWsFrame({
      type: "owner_device:challenge",
      requestId: badHandle.requestId,
      ownerRootPubKey: root.pubKey,
      rootKeyId: root.keyId,
      pakeA: bytesToBase64Url(badStart.pA),
    })
    await badHandle.submitCode("123456")
    const badSub = sent[1]!
    if (badSub.type !== "owner_device:submit") throw new Error("expected submit")
    const badCert = await issueCert(root, {
      ownerUserId: "u_alice", devicePubKey: badSub.devicePubKey, deviceKeyId: badSub.deviceKeyId,
    })
    await handleOwnerDeviceWsFrame({
      type: "owner_device:approve",
      requestId: badHandle.requestId,
      ownerRootPubKey: root.pubKey,
      cert: badCert,
      confirmA: "X".repeat(43),
    })
    await expect(badHandle.promise).rejects.toThrow(/OWNER_PAIR_CONFIRM_INVALID/)

    // Track B P2-1: mismatched cert.allowedScopes vs requestedScopes is rejected fail-closed
    sent.length = 0
    const scopeHandle = requestDeviceApproval((f) => sent.push(f), {
      deviceLabel: "iPad", ownerUserId: "u_alice", allowedScopes: ["message:send"],
    })
    await vi.waitFor(() => expect(sent.length).toBe(1))
    const scopeW = await deriveSpake2PasswordScalar("246810", scopeHandle.requestId, "u_alice")
    const scopeCtx = buildSpake2PairingContext({
      ownerUserId: "u_alice", rootKeyId: root.keyId, requestId: scopeHandle.requestId,
    })
    const scopeStart = spake2StartA(scopeW)
    await handleOwnerDeviceWsFrame({
      type: "owner_device:challenge",
      requestId: scopeHandle.requestId,
      ownerRootPubKey: root.pubKey,
      rootKeyId: root.keyId,
      pakeA: bytesToBase64Url(scopeStart.pA),
    })
    await scopeHandle.submitCode("246810")
    const scopeSub = sent[1]!
    if (scopeSub.type !== "owner_device:submit") throw new Error("expected submit")
    const scopeKeys = await spake2FinishA({
      x: scopeStart.x, w: scopeW, pA: scopeStart.pA, pB: base64UrlToBytes(scopeSub.pakeB)!, ...scopeCtx,
    })
    const widerCert = await issueCert(root, {
      ownerUserId: "u_alice",
      devicePubKey: scopeSub.devicePubKey,
      deviceKeyId: scopeSub.deviceKeyId,
      allowedScopes: OWNER_ALL_DELEGATABLE_SCOPES,
    })
    await handleOwnerDeviceWsFrame({
      type: "owner_device:approve",
      requestId: scopeHandle.requestId,
      ownerRootPubKey: root.pubKey,
      cert: widerCert,
      confirmA: await computePairingConfirmA(scopeKeys.KcA, {
        requestId: scopeHandle.requestId, devicePubKey: scopeSub.devicePubKey, rootKeyId: root.keyId,
      }),
    })
    await expect(scopeHandle.promise).rejects.toThrow(/OWNER_CERT_SCOPE_MISMATCH/)

    // Cancel sends bidirectional owner_device:reject { reason: "cancelled" }.
    sent.length = 0
    const cancelHandle = requestDeviceApproval((f) => sent.push(f), { deviceLabel: "iPad", ownerUserId: "u_alice" })
    await vi.waitFor(() => expect(sent.length).toBe(1))
    cancelHandle.cancel()
    await expect(cancelHandle.promise).rejects.toThrow(/cancelled/i)
    expect(sent[1]).toEqual({ type: "owner_device:reject", requestId: cancelHandle.requestId, reason: "cancelled" })

    // Pair normally with cert expiring in 2 days (within 7d silent renew window).
    sent.length = 0
    const now = Date.now()
    const h = requestDeviceApproval((f) => sent.push(f), { deviceLabel: "iPad", ownerUserId: "u_alice" })
    await vi.waitFor(() => expect(sent.length).toBe(1))
    const w2 = await deriveSpake2PasswordScalar("654321", h.requestId, "u_alice")
    const ctx2 = buildSpake2PairingContext({
      ownerUserId: "u_alice", rootKeyId: root.keyId, requestId: h.requestId,
    })
    const start2 = spake2StartA(w2)
    await handleOwnerDeviceWsFrame({
      type: "owner_device:challenge",
      requestId: h.requestId,
      ownerRootPubKey: root.pubKey,
      rootKeyId: root.keyId,
      pakeA: bytesToBase64Url(start2.pA),
    })
    await h.submitCode("654321")
    const sub2 = sent[1]!
    if (sub2.type !== "owner_device:submit") throw new Error("expected submit")
    const keys2 = await spake2FinishA({
      x: start2.x, w: w2, pA: start2.pA, pB: base64UrlToBytes(sub2.pakeB)!, ...ctx2,
    })
    const expiringCert = await issueCert(root, {
      ownerUserId: "u_alice",
      devicePubKey: sub2.devicePubKey,
      deviceKeyId: sub2.deviceKeyId,
      issuedAt: now - 12 * 86_400_000,
      expiresAt: now + 2 * 86_400_000,
      enrolledAt: now - 12 * 86_400_000,
      maxLifetimeExp: now + 78 * 86_400_000,
    })
    await handleOwnerDeviceWsFrame({
      type: "owner_device:approve",
      requestId: h.requestId,
      ownerRootPubKey: root.pubKey,
      cert: expiringCert,
      confirmA: await computePairingConfirmA(keys2.KcA, {
        requestId: h.requestId, devicePubKey: sub2.devicePubKey, rootKeyId: root.keyId,
      }),
    })
    await h.promise

    const renewSent: OwnerDeviceWsFrame[] = []
    const renewPromise = maybeSilentRenewCert((f) => renewSent.push(f), { ownerUserId: "u_alice", nowMs: now })
    await vi.waitFor(() => expect(renewSent.length).toBe(1))
    const rReq = renewSent[0]!
    if (rReq.type !== "owner_device:request") throw new Error("expected renew")
    const freshCert = await issueCert(root, {
      ownerUserId: "u_alice",
      devicePubKey: sub2.devicePubKey,
      deviceKeyId: sub2.deviceKeyId,
      issuedAt: now,
      expiresAt: now + OWNER_DEVICE_CERT_MAX_TTL_MS,
      enrolledAt: expiringCert.enrolledAt,
      maxLifetimeExp: expiringCert.maxLifetimeExp,
    })
    await handleOwnerDeviceWsFrame({
      type: "owner_device:approve",
      requestId: rReq.requestId,
      ownerRootPubKey: root.pubKey,
      cert: freshCert,
    })
    expect((await renewPromise).status).toBe("renewed")

    // Track B P1-1: Silent renew rejection with "revoked" purges stored cert & emits ownerAuthRequired!
    const authEvents: string[] = []
    const unsubAuth = onOwnerAuthRequired((e) => authEvents.push(e.scope))
    const revokedRenewSent: OwnerDeviceWsFrame[] = []
    const revokedRenew = maybeSilentRenewCert((f) => revokedRenewSent.push(f), {
      ownerUserId: "u_alice", nowMs: now + 9 * 86_400_000,
    })
    await vi.waitFor(() => expect(revokedRenewSent.length).toBe(1))
    await handleOwnerDeviceWsFrame({
      type: "owner_device:reject",
      requestId: revokedRenewSent[0]!.requestId,
      reason: "revoked",
    })
    await expect(revokedRenew).rejects.toThrow(/revoked/)
    expect((await getStoredDeviceAuth("u_alice"))?.cert).toBeUndefined()
    expect(hasAuthorizedDeviceCertHint("u_alice")).toBe(false)
    expect(authEvents).toEqual(["owner:inventory"])
    unsubAuth()

    // Rejects blank deviceLabel
    await expect(
      requestDeviceApproval(() => {}, { deviceLabel: "   ", ownerUserId: "u_alice" }).promise,
    ).rejects.toThrow(/Device label is required/)

    await clearStoredDeviceCert("u_alice")
    idb.stores.get("device_identity")?.set("pending", { deviceId: "stale_pending" })
    await clearAllStoredDeviceAuth()
    expect(idb.stores.get("device_identity")?.size ?? 0).toBe(0)

    idb.stores.get("device_identity")?.set("pending", { deviceId: "stale" })
    notifyAccountStorageReset()
    await vi.waitFor(() => expect(idb.stores.get("device_identity")?.size ?? 0).toBe(0))
    clearDesktopOwnerAuthCaches()
    expect(hasAuthorizedDeviceCertHint(null)).toBe(false)
    expect(hasAuthorizedDeviceCertHint("u_alice")).toBe(false)
    expect(await getStoredDeviceAuth("u_alice")).toBeNull()

    type ExportedTypes = [
      DeviceApprovalHandle,
      DeviceApprovalOutcome,
      DeviceChallengeInfo,
      SilentRenewOutcome,
      StoredDeviceAuthSummary,
      DesktopFinishPairingResult,
      DesktopStartPairingResult,
      DesktopOwnerStateSnapshot,
      DesktopRenewDeviceCertResult,
      DesktopRevokeDeviceResult,
      DesktopTrustedDeviceRecord,
      OwnerPublicKeyInfo,
      OwnerTrustBootstrapResult,
      OwnerTrustRebindResult,
    ]
    const typeCheck: ExportedTypes | null = null
    expect(typeCheck).toBeNull()
  })
})
