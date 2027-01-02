import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import {
  OWNER_ALL_DELEGATABLE_SCOPES,
  OWNER_AUTH_MSG_DOMAIN,
  OWNER_DEVICE_CERT_MAX_TTL_MS,
  OWNER_DEVICE_MAX_LIFETIME_MS,
  base64UrlToBytes,
  buildOwnerSigningInput,
  buildSpake2PairingContext,
  bytesToBase64Url,
  computePairingConfirmA,
  computePairingConfirmB,
  deriveSpake2PasswordScalar,
  verifyEd25519Signature,
  verifyOwnerDeviceCert,
  type OwnerCertAllowedScopes,
  type OwnerDeviceCert,
  type OwnerDeviceWsFrame,
} from "@alook/shared/owner-auth"
const analyticsMock = vi.hoisted(() => ({ trackAnalyticsEvent: vi.fn() }))

vi.mock("@/lib/analytics-foundation", () => ({
  trackAnalyticsEvent: (event: Record<string, unknown>) => analyticsMock.trackAnalyticsEvent(event),
}))

import { notifyAccountStorageReset } from "@/lib/account-storage-reset"
import { createOwnerKeyFixture, type OwnerKeyFixture } from "@/test/owner-auth-fixtures"
import {
  OWNER_DEVICE_CERT_HINT_PREFIX,
  clearDesktopOwnerAuthCaches,
  getOwnerAccountEpoch,
  hasAuthorizedDeviceCertHint,
  onOwnerAuthRequired,
  rememberActiveOwnerUserId,
  resetOwnerStubForTest,
} from "./egress-stub"
import {
  OWNER_DEVICE_AUTH_BROADCAST_CHANNEL,
  clearAllStoredDeviceAuth,
  clearStoredDeviceCert,
  getStoredDeviceAuth,
  handleOwnerDeviceWsFrame,
  invalidateStoredDeviceAuthCache,
  isStoredDeviceCertUnexpired,
  isWebCryptoEd25519Supported,
  maybeSilentRenewCert,
  requestDeviceApproval,
  requestSecondaryBotAttestation,
  resetDeviceAuthForTest,
  signEnvelopeWithDeviceCert,
} from "./device-auth"

function installMemoryIndexedDB(opts?: { failOpen?: boolean }) {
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
  }
  vi.stubGlobal("indexedDB", fakeIdb)
  return { stores, getOpenCount: () => openCount }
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
  return { map }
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

async function runSpake2Pairing(
  root: OwnerKeyFixture,
  opts: {
    code: string
    deviceLabel?: string
    requestedScopes?: OwnerCertAllowedScopes
    certOverrides?: Partial<Parameters<OwnerKeyFixture["issueCert"]>[0]>
    confirmAOverride?: string
    minRevocationRev?: number
    beforeSubmit?: (ctx: {
      handle: ReturnType<typeof requestDeviceApproval>
      reqFrame: Extract<OwnerDeviceWsFrame, { type: "owner_device:request" }>
      challengeFrame: Extract<OwnerDeviceWsFrame, { type: "owner_device:challenge" }>
      sent: OwnerDeviceWsFrame[]
    }) => Promise<void>
  },
) {
  const sent: OwnerDeviceWsFrame[] = []
  let challengeCalls = 0
  const wrongCodes: number[] = []
  const handle = requestDeviceApproval((f) => sent.push(f), {
    deviceLabel: opts.deviceLabel ?? "iPad",
    ownerUserId: "u_alice",
    allowedScopes: opts.requestedScopes,
    onChallenge: () => { challengeCalls += 1 },
    onWrongCode: (left) => { wrongCodes.push(left) },
  })
  await vi.waitFor(() => expect(sent.length).toBe(1))
  const reqFrame = sent[0]!
  if (reqFrame.type !== "owner_device:request") throw new Error("expected request")
  const w = await deriveSpake2PasswordScalar(opts.code, reqFrame.requestId, "u_alice")
  const ctx = buildSpake2PairingContext({
    ownerUserId: "u_alice", rootKeyId: root.keyId, requestId: reqFrame.requestId,
  })
  const deskStart = spake2StartA(w)
  const challengeFrame: Extract<OwnerDeviceWsFrame, { type: "owner_device:challenge" }> = {
    type: "owner_device:challenge",
    requestId: reqFrame.requestId,
    ownerRootPubKey: root.pubKey,
    rootKeyId: root.keyId,
    pakeA: bytesToBase64Url(deskStart.pA),
    desktopLabel: "MacBook Pro",
  }
  await handleOwnerDeviceWsFrame(challengeFrame)
  await opts.beforeSubmit?.({ handle, reqFrame, challengeFrame, sent })
  await handle.submitCode(opts.code)
  const submit = sent[sent.length - 1]!
  if (submit.type !== "owner_device:submit") throw new Error("expected submit")
  const deskKeys = await spake2FinishA({
    x: deskStart.x, w, pA: deskStart.pA, pB: base64UrlToBytes(submit.pakeB)!, ...ctx,
  })
  const cert = await root.issueCert({
    devicePubKey: submit.devicePubKey,
    deviceKeyId: submit.deviceKeyId,
    ...opts.certOverrides,
  })
  const confirmA = opts.confirmAOverride ?? await computePairingConfirmA(deskKeys.KcA, {
    requestId: reqFrame.requestId, devicePubKey: submit.devicePubKey, rootKeyId: root.keyId,
  })
  await handleOwnerDeviceWsFrame({
    type: "owner_device:approve",
    requestId: reqFrame.requestId,
    ownerRootPubKey: root.pubKey,
    cert,
    ...(opts.minRevocationRev !== undefined ? { minRevocationRev: opts.minRevocationRev } : {}),
    confirmA,
  })
  return { handle, reqFrame, submit, deskKeys, cert, sent, challengeCalls, wrongCodes }
}

describe("device-auth V10 (RFC 9382 SPAKE2-P256 Apple 2FA, IDB isolation, <1ms hot path)", () => {
  let idb: ReturnType<typeof installMemoryIndexedDB>

  beforeEach(() => {
    idb = installMemoryIndexedDB()
    analyticsMock.trackAnalyticsEvent.mockReset()
    resetDeviceAuthForTest()
    resetOwnerStubForTest()
  })

  afterEach(() => {
    resetDeviceAuthForTest()
    resetOwnerStubForTest()
    vi.unstubAllGlobals()
    vi.restoreAllMocks()
  })

  it("completes RFC 9382 SPAKE2-P256 pairing with wrong-code retry, verifies confirmA, and signs <1ms", async () => {
    expect(await isWebCryptoEd25519Supported()).toBe(true)
    expect(OWNER_DEVICE_CERT_HINT_PREFIX).toBe("alook:owner-device-cert-present:")
    const root = await createOwnerKeyFixture("u_alice")
    rememberActiveOwnerUserId("u_alice")

    const { handle, reqFrame, submit, deskKeys, sent, challengeCalls, wrongCodes } = await runSpake2Pairing(root, {
      code: "482917",
      deviceLabel: "Safari Mobile",
      minRevocationRev: 2,
      beforeSubmit: async ({ handle: h, reqFrame: rf, challengeFrame, sent: s }) => {
        expect(rf.kind).toBe("pair")
        await handleOwnerDeviceWsFrame({ ...challengeFrame, pakeA: "Z".repeat(87) })
        // Wrong code + concurrent submitCode re-entrancy guard -> emits only ONE submit!
        await Promise.all([h.submitCode("000000"), h.submitCode("000000")])
        expect(s.length).toBe(2)
        await handleOwnerDeviceWsFrame({
          type: "owner_device:reject",
          requestId: rf.requestId,
          reason: "wrong_code",
          attemptsLeft: 2,
        })
      },
    })
    expect(challengeCalls).toBe(1)
    expect(wrongCodes).toEqual([2])
    expect(sent.length).toBe(3)
    expect(submit.confirmB).toBe(await computePairingConfirmB(deskKeys.KcB, {
      requestId: reqFrame.requestId, devicePubKey: submit.devicePubKey, deviceLabel: submit.deviceLabel,
    }))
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
    const root = await createOwnerKeyFixture("u_alice")
    rememberActiveOwnerUserId("u_alice")

    const bad = await runSpake2Pairing(root, { code: "123456", confirmAOverride: "X".repeat(43) })
    await expect(bad.handle.promise).rejects.toThrow(/OWNER_PAIR_CONFIRM_INVALID/)

    const scopeBad = await runSpake2Pairing(root, {
      code: "246810",
      requestedScopes: ["message:send"],
      certOverrides: { allowedScopes: OWNER_ALL_DELEGATABLE_SCOPES },
    })
    await expect(scopeBad.handle.promise).rejects.toThrow(/OWNER_CERT_SCOPE_MISMATCH/)

    // Cancel sends bidirectional owner_device:reject { reason: "cancelled" }.
    const cancelSent: OwnerDeviceWsFrame[] = []
    const cancelHandle = requestDeviceApproval((f) => cancelSent.push(f), {
      deviceLabel: "iPad", ownerUserId: "u_alice",
    })
    await vi.waitFor(() => expect(cancelSent.length).toBe(1))
    cancelHandle.cancel()
    await expect(cancelHandle.promise).rejects.toThrow(/cancelled/i)
    expect(cancelSent[1]).toEqual({
      type: "owner_device:reject", requestId: cancelHandle.requestId, reason: "cancelled",
    })

    // Pair with cert at day 89-90 (1 day left before old 90d cap, inside 7d silent renew window).
    const now = Date.now()
    const STEP1_ISSUE_TTL_MS = 14 * 86_400_000
    const paired = await runSpake2Pairing(root, {
      code: "654321",
      certOverrides: {
        issuedAt: now - 13 * 86_400_000,
        expiresAt: now + 86_400_000,
        enrolledAt: now - 89 * 86_400_000,
        maxLifetimeExp: now + 86_400_000,
      },
    })
    await paired.handle.promise

    const storedBeforeRenew = await getStoredDeviceAuth("u_alice")
    expect(isStoredDeviceCertUnexpired(storedBeforeRenew, now)).toBe(true)
    expect(isStoredDeviceCertUnexpired(
      storedBeforeRenew && storedBeforeRenew.cert
        ? { ...storedBeforeRenew, cert: { ...storedBeforeRenew.cert, maxLifetimeExp: now - 1000 } }
        : null,
      now,
    )).toBe(true)
    expect(isStoredDeviceCertUnexpired(
      storedBeforeRenew && storedBeforeRenew.cert
        ? { ...storedBeforeRenew, cert: { ...storedBeforeRenew.cert, expiresAt: now - 1000 } }
        : null,
      now,
    )).toBe(false)

    const renewSent: OwnerDeviceWsFrame[] = []
    const renewPromise = maybeSilentRenewCert((f) => renewSent.push(f), { ownerUserId: "u_alice", nowMs: now })
    await vi.waitFor(() => expect(renewSent.length).toBe(1))
    const rReq = renewSent[0]!
    if (rReq.type !== "owner_device:request") throw new Error("expected renew")
    const freshCert = await root.issueCert({
      devicePubKey: paired.submit.devicePubKey,
      deviceKeyId: paired.submit.deviceKeyId,
      issuedAt: now,
      expiresAt: now + STEP1_ISSUE_TTL_MS,
      enrolledAt: now,
      maxLifetimeExp: now + OWNER_DEVICE_MAX_LIFETIME_MS,
    })
    await handleOwnerDeviceWsFrame({
      type: "owner_device:approve",
      requestId: rReq.requestId,
      ownerRootPubKey: root.pubKey,
      cert: freshCert,
    })
    const renewResult = await renewPromise
    expect(renewResult.status).toBe("renewed")
    if (renewResult.status !== "renewed") throw new Error("expected renewed")
    expect(renewResult.cert.enrolledAt).toBe(now)
    expect(renewResult.cert.maxLifetimeExp).toBe(now + OWNER_DEVICE_MAX_LIFETIME_MS)
    expect(renewResult.cert.expiresAt - renewResult.cert.issuedAt).toBe(STEP1_ISSUE_TTL_MS)
    expect(await verifyOwnerDeviceCert(renewResult.cert, root.pubKey, {
      ownerUserId: "u_alice", strictExpiry: true, nowMs: now,
    })).toBe(true)

    // Unexpired cert with stale maxLifetimeExp <= nowMs still renews instead of skipping
    const staleStored = idb.stores.get("device_identity")?.get("owner:u_alice") as { cert: OwnerDeviceCert }
    staleStored.cert = {
      ...renewResult.cert,
      issuedAt: now - 13 * 86_400_000,
      expiresAt: now + 86_400_000,
      enrolledAt: now - 95 * 86_400_000,
      maxLifetimeExp: now - 5 * 86_400_000,
    }
    const staleSent: OwnerDeviceWsFrame[] = []
    const staleRenew = maybeSilentRenewCert((f) => staleSent.push(f), { ownerUserId: "u_alice", nowMs: now })
    await vi.waitFor(() => expect(staleSent.length).toBe(1))
    await handleOwnerDeviceWsFrame({
      type: "owner_device:approve",
      requestId: staleSent[0]!.requestId,
      ownerRootPubKey: root.pubKey,
      cert: freshCert,
    })
    expect((await staleRenew).status).toBe("renewed")

    // Non-revoking silent renew rejection ("invalid", e.g. locked keychain/skew) keeps valid stored cert intact
    const authEvents: string[] = []
    const unsubAuth = onOwnerAuthRequired((e) => authEvents.push(e.scope))
    const transientSent: OwnerDeviceWsFrame[] = []
    const transientRenew = maybeSilentRenewCert((f) => transientSent.push(f), {
      ownerUserId: "u_alice", nowMs: now + 9 * 86_400_000,
    })
    await vi.waitFor(() => expect(transientSent.length).toBe(1))
    await handleOwnerDeviceWsFrame({
      type: "owner_device:reject",
      requestId: transientSent[0]!.requestId,
      reason: "invalid",
    })
    await expect(transientRenew).rejects.toThrow(/invalid/)
    expect((await getStoredDeviceAuth("u_alice"))?.cert).toEqual(freshCert)
    expect(hasAuthorizedDeviceCertHint("u_alice")).toBe(true)
    expect(authEvents).toEqual([])

    // Silent renew rejection with "revoked" purges stored cert & emits ownerAuthRequired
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
  })

  it("covers epoch storage wipe, IDB errors, Ed25519 fallback, pairing errors, and silent renew skips", async () => {
    const { map } = installMemoryLocalStorage()
    const { stores } = installMemoryIndexedDB()
    rememberActiveOwnerUserId("u-1")
    const epoch1 = getOwnerAccountEpoch()
    map.set(`${OWNER_DEVICE_CERT_HINT_PREFIX}u-1`, "1")
    map.set("unrelated:key", "keep")
    const idStore = new Map<string, unknown>([["device:u-1", { deviceKeyId: "k1", ownerUserId: "u-1" }]])
    stores.set("device_identity", idStore)

    await clearAllStoredDeviceAuth(epoch1 + 99)
    expect(map.get(`${OWNER_DEVICE_CERT_HINT_PREFIX}u-1`)).toBe("1")
    expect(idStore.size).toBe(1)

    await clearAllStoredDeviceAuth(epoch1)
    expect(map.has(`${OWNER_DEVICE_CERT_HINT_PREFIX}u-1`)).toBe(false)
    expect(map.get("unrelated:key")).toBe("keep")
    expect(idStore.size).toBe(0)

    await clearStoredDeviceCert("u-1")
    expect(await getStoredDeviceAuth("u-1")).toBeNull()

    resetDeviceAuthForTest()
    installMemoryIndexedDB({ failOpen: true })
    await expect(getStoredDeviceAuth("u-1")).rejects.toThrow(/idb open failed/)

    resetDeviceAuthForTest()
    vi.stubGlobal("indexedDB", undefined)
    expect(await getStoredDeviceAuth("u-1")).toBeNull()

    installMemoryIndexedDB()
    resetDeviceAuthForTest()
    vi.spyOn(crypto.subtle, "generateKey").mockRejectedValueOnce(new Error("unsupported"))
    expect(await isWebCryptoEd25519Supported()).toBe(false)
    resetDeviceAuthForTest()

    const sent: unknown[] = []
    const waitSent = async (prev: number) => {
      await vi.waitFor(() => expect(sent.length).toBeGreaterThan(prev))
    }
    const h1 = requestDeviceApproval((f) => sent.push(f), { deviceLabel: "Web", ownerUserId: "u-1", timeoutMs: 500 })
    await expect(h1.submitCode("123456")).rejects.toThrow("OWNER_PAIR_NOT_READY")
    await waitSent(0)
    clearDesktopOwnerAuthCaches()
    await expect(h1.promise).rejects.toThrow("Account session changed")

    const hTimeout = requestDeviceApproval((f) => sent.push(f), {
      deviceLabel: "Web", ownerUserId: "u-1", timeoutMs: 25,
    })
    await expect(hTimeout.promise).rejects.toThrow(/timed out/i)

    const root = await createOwnerKeyFixture("u-1")
    expect(await handleOwnerDeviceWsFrame({
      type: "owner_device:challenge",
      requestId: "req_bad",
      ownerRootPubKey: "bad",
      rootKeyId: root.keyId,
      pakeA: "A".repeat(87),
    })).toBe(false)

    const fakeCertNow = Date.now()
    const fakeCert: OwnerDeviceCert = {
      v: 1,
      ownerUserId: "u-1",
      deviceKeyId: root.keyId,
      devicePubKey: root.pubKey,
      deviceLabel: "Web 2",
      allowedScopes: OWNER_ALL_DELEGATABLE_SCOPES,
      issuedAt: fakeCertNow,
      expiresAt: fakeCertNow + OWNER_DEVICE_CERT_MAX_TTL_MS,
      enrolledAt: fakeCertNow,
      maxLifetimeExp: fakeCertNow + OWNER_DEVICE_MAX_LIFETIME_MS,
      issuerKeyId: root.keyId,
      issuerSig: "A".repeat(86),
    }

    const errorCases: Array<{
      frames: (reqId: string) => OwnerDeviceWsFrame[]
      expectErr: RegExp
      expectStatuses?: string[]
    }> = [
      {
        frames: (reqId) => [{
          type: "owner_device:challenge", requestId: reqId,
          ownerRootPubKey: root.pubKey, rootKeyId: "B".repeat(22), pakeA: "A".repeat(87),
        }],
        expectErr: /OWNER_CHALLENGE_KEYID_MISMATCH/,
      },
      {
        frames: (reqId) => [{
          type: "owner_device:approve", requestId: reqId,
          ownerRootPubKey: root.pubKey, cert: fakeCert, confirmA: "C".repeat(43),
        }],
        expectErr: /OWNER_CERT_ROOT_MISMATCH/,
      },
      {
        frames: (reqId) => [
          {
            type: "owner_device:challenge", requestId: reqId,
            ownerRootPubKey: root.pubKey, rootKeyId: root.keyId, pakeA: "A".repeat(87),
          },
          {
            type: "owner_device:approve", requestId: reqId,
            ownerRootPubKey: root.pubKey, cert: fakeCert, confirmA: "C".repeat(43),
          },
        ],
        expectErr: /OWNER_PAIR_CONFIRM_MISSING/,
      },
      {
        frames: (reqId) => [{ type: "owner_device:status", requestId: reqId, status: "desktop_offline" }],
        expectErr: /desktop_offline/,
        expectStatuses: ["desktop_offline"],
      },
    ]
    for (const c of errorCases) {
      const statuses: string[] = []
      const prev = sent.length
      const h = requestDeviceApproval((f) => sent.push(f), {
        deviceLabel: "Web 2", ownerUserId: "u-1", timeoutMs: 500, onStatus: (s) => statuses.push(s),
      })
      await waitSent(prev)
      for (const frame of c.frames(h.requestId)) await handleOwnerDeviceWsFrame(frame)
      await expect(h.promise).rejects.toThrow(c.expectErr)
      if (c.expectStatuses) expect(statuses).toEqual(c.expectStatuses)
    }
    expect(await handleOwnerDeviceWsFrame({ type: "owner_device:request", requestId: "x" } as never)).toBe(false)

    // maybeSilentRenewCert skips: no_cert, expired
    const now = Date.now()
    const freshIdb = installMemoryIndexedDB()
    const renewCases: Array<[OwnerDeviceCert | null, string]> = [
      [null, "no_cert"],
      [{ ...fakeCert, expiresAt: now - 1000 }, "expired"],
    ]
    for (const [cert, reason] of renewCases) {
      if (cert) {
        const mapStore = freshIdb.stores.get("device_identity") ?? new Map<string, unknown>()
        freshIdb.stores.set("device_identity", mapStore)
        mapStore.set("owner:u-1", {
          deviceKeyId: root.keyId, devicePubKey: root.pubKey, deviceLabel: "Web",
          ownerUserId: "u-1", ownerRootPubKey: root.pubKey, minRevocationRev: 0, cert,
        })
      }
      resetDeviceAuthForTest()
      expect(await maybeSilentRenewCert(() => {}, { ownerUserId: "u-1", nowMs: now })).toEqual({
        status: "skipped", reason,
      })
    }
  })

  it("#10 resets the 180s approval timer when owner_device:challenge arrives", async () => {
    const timerRoot = await createOwnerKeyFixture("u-timer")
    installMemoryIndexedDB()
    resetDeviceAuthForTest()
    rememberActiveOwnerUserId("u-timer")
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "Date"] })
    try {
      const sent: OwnerDeviceWsFrame[] = []
      let resolveSent!: () => void
      const firstSent = new Promise<void>((resolve) => { resolveSent = resolve })
      const handle = requestDeviceApproval((f) => {
        sent.push(f)
        resolveSent()
      }, {
        deviceLabel: "Safari on iPhone",
        ownerUserId: "u-timer",
      })
      await firstSent
      expect(sent).toHaveLength(1)

      let settled = false
      let errMsg = ""
      void handle.promise.catch((err: unknown) => {
        settled = true
        errMsg = err instanceof Error ? err.message : String(err)
      })

      // 120s pass before Desktop user clicks Allow -> challenge arrives and resets TTL to full 180s
      await vi.advanceTimersByTimeAsync(120_000)
      expect(settled).toBe(false)
      await handleOwnerDeviceWsFrame({
        type: "owner_device:challenge",
        requestId: handle.requestId,
        ownerRootPubKey: timerRoot.pubKey,
        rootKeyId: timerRoot.keyId,
        pakeA: "A".repeat(87),
        desktopLabel: "Main Mac",
      })

      // Another 100s pass (220s total > initial 180s, but only 100s post-challenge) -> still alive
      await vi.advanceTimersByTimeAsync(100_000)
      expect(settled).toBe(false)

      // Remaining 81s pass (181s post-challenge) -> times out cleanly
      await vi.advanceTimersByTimeAsync(81_000)
      expect(settled).toBe(true)
      expect(errMsg).toContain("timed out")
    } finally {
      vi.useRealTimers()
    }
  })

  it("#4 calls navigator.storage.persist() after pairing and #10 syncs cross-tab cache", async () => {
    const root = await createOwnerKeyFixture("u-persist")
    const idb = installMemoryIndexedDB()
    const memStore = new Map<string, string>()
    vi.stubGlobal("localStorage", {
      get length() { return memStore.size },
      key: (i: number) => [...memStore.keys()][i] ?? null,
      getItem: (k: string) => memStore.get(k) ?? null,
      setItem: (k: string, v: string) => { memStore.set(k, v) },
      removeItem: (k: string) => { memStore.delete(k) },
    })
    resetDeviceAuthForTest()
    rememberActiveOwnerUserId("u-persist")

    // First verify #10 cross-tab null cache bypass when sibling tab writes IDB + localStorage hint
    expect(await getStoredDeviceAuth("u-persist")).toBeNull()
    const mapStore = idb.stores.get("device_identity") ?? new Map<string, unknown>()
    idb.stores.set("device_identity", mapStore)
    const now = Date.now()
    const kp = await crypto.subtle.generateKey("Ed25519", false, ["sign", "verify"]) as CryptoKeyPair
    const rawPub = new Uint8Array(await crypto.subtle.exportKey("raw", kp.publicKey))
    const devPub = bytesToBase64Url(rawPub)
    const devCert = await root.issueCert({
      deviceKeyId: "D".repeat(22),
      devicePubKey: devPub,
      deviceLabel: "Sibling Chrome",
      allowedScopes: OWNER_ALL_DELEGATABLE_SCOPES,
      issuedAt: now,
      expiresAt: now + OWNER_DEVICE_CERT_MAX_TTL_MS,
      enrolledAt: now,
      maxLifetimeExp: now + OWNER_DEVICE_MAX_LIFETIME_MS,
    })
    mapStore.set("owner:u-persist", {
      deviceId: "dev_sib",
      deviceKeyId: "D".repeat(22),
      devicePubKey: devPub,
      deviceLabel: "Sibling Chrome",
      privateKey: kp.privateKey,
      publicKey: kp.publicKey,
      ownerUserId: "u-persist",
      ownerRootPubKey: root.pubKey,
      cert: devCert,
      minRevocationRev: 0,
    })
    localStorage.setItem(`${OWNER_DEVICE_CERT_HINT_PREFIX}u-persist`, "1")
    const synced = await getStoredDeviceAuth("u-persist")
    expect(synced?.deviceId).toBe("dev_sib")
    invalidateStoredDeviceAuthCache("u-persist")
    invalidateStoredDeviceAuthCache(null)

    // Now test #4 navigator.storage.persist() (including rejection resilience) + BroadcastChannel emit on approve
    resetDeviceAuthForTest()
    rememberActiveOwnerUserId("u_alice")
    const persistMock = vi.fn().mockRejectedValueOnce(new Error("persist blocked"))
    const origStorageDesc = Object.getOwnPropertyDescriptor(navigator, "storage")
    Object.defineProperty(navigator, "storage", {
      configurable: true,
      value: { persist: persistMock },
    })
    const bcMessages: Array<{ channel: string; data: unknown }> = []
    class MockBroadcastChannel {
      name: string
      constructor(name: string) { this.name = name }
      postMessage(data: unknown) { bcMessages.push({ channel: this.name, data }) }
      close() {}
    }
    vi.stubGlobal("BroadcastChannel", MockBroadcastChannel)
    try {
      const aliceRoot = await createOwnerKeyFixture("u_alice")
      const { handle, submit } = await runSpake2Pairing(aliceRoot, {
        code: "654321",
        deviceLabel: "Chrome on Mac",
      })
      const out = await handle.promise
      expect(out.cert.deviceKeyId).toBe(submit.deviceKeyId)
      expect(persistMock).toHaveBeenCalledTimes(1)
      expect(bcMessages).toContainEqual({
        channel: OWNER_DEVICE_AUTH_BROADCAST_CHANNEL,
        data: { type: "cert_updated", ownerUserId: "u_alice" },
      })

      // P2-4: sandboxed WebView where reading navigator.storage throws SecurityError still completes pairing
      resetDeviceAuthForTest()
      rememberActiveOwnerUserId("u_alice")
      Object.defineProperty(navigator, "storage", {
        configurable: true,
        get() { throw new DOMException("Access denied", "SecurityError") },
      })
      const { handle: sandboxHandle, submit: sandboxSubmit } = await runSpake2Pairing(aliceRoot, {
        code: "123456",
        deviceLabel: "Sandboxed WebView",
      })
      const sandboxOut = await sandboxHandle.promise
      expect(sandboxOut.cert.deviceKeyId).toBe(sandboxSubmit.deviceKeyId)
    } finally {
      vi.unstubAllGlobals()
      if (origStorageDesc) Object.defineProperty(navigator, "storage", origStorageDesc)
      else Reflect.deleteProperty(navigator, "storage")
    }
  })

  it("#7 requestSecondaryBotAttestation handles approve, mismatch, skip, and disconnect", async () => {
    const root = await createOwnerKeyFixture("u_alice")
    const otherRoot = await createOwnerKeyFixture("u_alice")
    const botKey = await createOwnerKeyFixture("u_alice")
    rememberActiveOwnerUserId("u_alice")

    // Unpaired device skips cleanly.
    const now = Date.now()
    expect(await requestSecondaryBotAttestation({
      ownerUserId: "u_alice",
      expectedRootPubKey: root.pubKey,
      machineId: "cm_sec_1",
      botKeyId: botKey.keyId,
      botPubKey: botKey.pubKey,
      nowMs: now,
      timeoutMs: 5_000,
      send: () => true,
    })).toEqual({ ok: false, reason: "skip" })

    // Pair device with all_delegatable cert (canonical cert.deviceLabel differs from local rec.deviceLabel).
    const paired = await runSpake2Pairing(root, { code: "123456", deviceLabel: "Secondary Mac" })
    const pairedOut = await paired.handle.promise

    // Root pubKey mismatch returns root_mismatch without sending a WS frame.
    const mismatchSend = vi.fn(() => true)
    expect(await requestSecondaryBotAttestation({
      ownerUserId: "u_alice",
      expectedRootPubKey: otherRoot.pubKey,
      machineId: "cm_sec_1",
      botKeyId: botKey.keyId,
      botPubKey: botKey.pubKey,
      nowMs: now,
      timeoutMs: 5_000,
      send: mismatchSend,
    })).toEqual({ ok: false, reason: "root_mismatch" })
    expect(mismatchSend).not.toHaveBeenCalled()

    // Disconnected WS rejects immediately.
    await expect(requestSecondaryBotAttestation({
      ownerUserId: "u_alice",
      expectedRootPubKey: root.pubKey,
      machineId: "cm_sec_1",
      botKeyId: botKey.keyId,
      botPubKey: botKey.pubKey,
      nowMs: now,
      timeoutMs: 5_000,
      send: () => false,
    })).rejects.toThrow(/WebSocket is not connected/)

    // Happy path: sends bot_attest frame and resolves root-signed bot:message cert on approve.
    const frames: Record<string, unknown>[] = []
    const attestPromise = requestSecondaryBotAttestation({
      ownerUserId: "u_alice",
      expectedRootPubKey: root.pubKey,
      machineId: "cm_sec_1",
      botKeyId: botKey.keyId,
      botPubKey: botKey.pubKey,
      nowMs: now,
      timeoutMs: 5_000,
      send: (f) => {
        frames.push(f)
        return true
      },
    })
    await vi.waitFor(() => expect(frames).toHaveLength(1))
    const reqFrame = frames[0]!
    expect(reqFrame.kind).toBe("bot_attest")
    expect(reqFrame.machineId).toBe("cm_sec_1")
    expect(reqFrame.deviceLabel).toBe(pairedOut.cert.deviceLabel)
    expect(reqFrame.deviceLabel).not.toBe("Secondary Mac")
    expect("botKeyId" in reqFrame).toBe(false)
    const botCert = await root.issueCert({
      devicePubKey: botKey.pubKey,
      deviceKeyId: botKey.keyId,
      deviceLabel: "Secondary Mac",
      allowedScopes: ["bot:message"],
      issuedAt: now,
      expiresAt: now + OWNER_DEVICE_CERT_MAX_TTL_MS,
      enrolledAt: now,
      maxLifetimeExp: now + OWNER_DEVICE_MAX_LIFETIME_MS,
    })
    await handleOwnerDeviceWsFrame({
      type: "owner_device:approve",
      requestId: String(reqFrame.requestId),
      ownerRootPubKey: root.pubKey,
      cert: botCert,
    })
    const res = await attestPromise
    expect(res).toEqual({ ok: true, cert: botCert })

    // R3 P1: Account switch mid-signWithRecord returns { ok: false, reason: "skip" } and NEVER calls opts.send.
    const origSign = crypto.subtle.sign.bind(crypto.subtle)
    const signSpy = vi.spyOn(crypto.subtle, "sign").mockImplementationOnce(async (...args) => {
      const sig = await origSign(...args)
      clearDesktopOwnerAuthCaches()
      return sig
    })
    const epochSend = vi.fn(() => true)
    try {
      expect(await requestSecondaryBotAttestation({
        ownerUserId: "u_alice",
        expectedRootPubKey: root.pubKey,
        machineId: "cm_sec_1",
        botKeyId: botKey.keyId,
        botPubKey: botKey.pubKey,
        nowMs: now,
        timeoutMs: 5_000,
        send: epochSend,
      })).toEqual({ ok: false, reason: "skip" })
      expect(epochSend).not.toHaveBeenCalled()
    } finally {
      signSpy.mockRestore()
    }
  })
})
