import {
  OWNER_ALL_DELEGATABLE_SCOPES, OWNER_AUTH_CERT_DOMAIN, OWNER_AUTH_CTRL_DOMAIN,
  OWNER_AUTH_EPHEMERAL_MAX_TTL_MS, OWNER_AUTH_MSG_DOMAIN, OWNER_AUTH_RENEW_DOMAIN,
  OWNER_ED25519_PUBKEY_RE, OwnerAuthEnvelopeSchema, OwnerDeviceCertSchema, base64UrlToBytes,
  buildOwnerSigningInput, buildSpake2PairingContext, bytesToBase64Url, computeOwnerKeyId,
  computeOwnerPayloadHash, computePairingConfirmA, computePairingConfirmB,
  deriveSpake2PasswordScalar, isScopeAllowedByCert, spake2FinishB, validateOwnerCertStructure,
  verifyEd25519Signature, type OwnerAuthEnvelope, type OwnerAuthScope, type OwnerCertAllowedScopes,
  type OwnerDeviceCert, type OwnerDeviceWsFrame,
} from "@alook/shared/owner-auth"
import { registerAccountStorageResetListener } from "@/lib/account-storage-reset"
import { trackAnalyticsEvent } from "@/lib/analytics-foundation"
import {
  emitOwnerAuthRequired, getActiveOwnerUserId, getOwnerAccountEpoch, registerOwnerCacheClearer,
  rememberActiveOwnerUserId, resetOwnerStubForTest, setDeviceCertHint,
} from "./egress-stub"

type ApproveFrame = Extract<OwnerDeviceWsFrame, { type: "owner_device:approve" }>
type ChallengeFrame = Extract<OwnerDeviceWsFrame, { type: "owner_device:challenge" }>
type StatusFrame = Extract<OwnerDeviceWsFrame, { type: "owner_device:status" }>

const DB_NAME = "alook-owner-device-auth"
const DB_VERSION = 3
const STORE_NAME = "device_identity"
const RENEW_WINDOW_MS = 7 * 86_400_000
const DEFAULT_APPROVAL_TIMEOUT_MS = 180_000

type StoredDeviceAuthRecord = {
  deviceId: string; deviceKeyId: string; devicePubKey: string; deviceLabel: string
  privateKey: CryptoKey; publicKey: CryptoKey
  ownerUserId?: string; ownerRootPubKey?: string; cert?: OwnerDeviceCert; minRevocationRev: number
}
export type StoredDeviceAuthSummary = Omit<StoredDeviceAuthRecord, "privateKey" | "publicKey">
export type DeviceChallengeInfo = {
  requestId: string; ownerRootPubKey: string; rootKeyId: string; pakeA: string; desktopLabel?: string
}
export type DeviceApprovalOutcome = { cert: OwnerDeviceCert; ownerRootPubKey: string; minRevocationRev: number }
export type DeviceApprovalHandle = {
  requestId: string
  promise: Promise<DeviceApprovalOutcome>
  submitCode: (code: string) => Promise<void>
  cancel: () => void
}
export type SilentRenewOutcome =
  | { status: "renewed"; cert: OwnerDeviceCert; minRevocationRev: number }
  | { status: "skipped"; reason: string }

type PendingRequest = {
  kind: "pair" | "renew"; ownerUserId?: string; deviceLabel: string
  devicePubKey: string; deviceKeyId: string; privateKey: CryptoKey
  requestedScopes: OwnerCertAllowedScopes; pinnedRootPubKey?: string; challengeReceived?: boolean
  sendWs?: (frame: OwnerDeviceWsFrame) => void
  challenge?: { ownerRootPubKey: string; rootKeyId: string; pakeA: string }
  pendingKcA?: Uint8Array
  submitting?: boolean
  onChallenge?: (info: DeviceChallengeInfo) => void
  onWrongCode?: (attemptsLeft: number) => void
  onStatus?: (status: StatusFrame["status"]) => void
  resolve: (outcome: DeviceApprovalOutcome) => void; reject: (err: Error) => void
  timer: ReturnType<typeof setTimeout>
}

function timingSafeEqualStrings(a: string, b: string): boolean {
  if (a.length !== b.length || a.length === 0) return false
  let diff = 0
  for (let i = 0; i < a.length; i += 1) diff |= a.charCodeAt(i) ^ b.charCodeAt(i)
  return diff === 0
}

let dbPromise: Promise<IDBDatabase> | null = null
let ed25519SupportCache: boolean | null = null
const cachedRecordsByKey = new Map<string, StoredDeviceAuthRecord | null>()
const pendingRequests = new Map<string, PendingRequest>()

export function randomBase64Url(byteLength = 16): string {
  const buf = new Uint8Array(byteLength)
  crypto.getRandomValues(buf)
  return bytesToBase64Url(buf)
}

const signEd25519 = async (key: CryptoKey, input: string): Promise<string> =>
  bytesToBase64Url(new Uint8Array(await crypto.subtle.sign("Ed25519", key, new TextEncoder().encode(input))))

const recordKey = (owner?: string | null): string => {
  const clean = owner?.trim() || getActiveOwnerUserId()
  return clean ? `owner:${clean}` : "pending"
}

export async function isWebCryptoEd25519Supported(): Promise<boolean> {
  if (ed25519SupportCache !== null) return ed25519SupportCache
  try {
    if (typeof crypto === "undefined" || !crypto.subtle) return (ed25519SupportCache = false)
    const kp = await crypto.subtle.generateKey("Ed25519", false, ["sign", "verify"]) as CryptoKeyPair
    return (ed25519SupportCache = (await crypto.subtle.exportKey("raw", kp.publicKey)).byteLength === 32)
  } catch { return (ed25519SupportCache = false) }
}

function getDb(): Promise<IDBDatabase> {
  if (dbPromise) return dbPromise
  dbPromise = new Promise<IDBDatabase>((resolve, reject) => {
    if (typeof indexedDB === "undefined") {
      dbPromise = null
      return reject(new Error("IndexedDB is unavailable in this browser"))
    }
    const req = indexedDB.open(DB_NAME, DB_VERSION)
    req.onupgradeneeded = () => {
      const db = req.result
      if (!db.objectStoreNames.contains(STORE_NAME)) db.createObjectStore(STORE_NAME)
    }
    req.onsuccess = () => {
      const db = req.result
      db.onclose = () => { dbPromise = null }
      db.onversionchange = () => {
        db.close()
        dbPromise = null
      }
      resolve(db)
    }
    req.onerror = () => {
      dbPromise = null
      reject(req.error ?? new Error("Failed opening owner device auth database"))
    }
  })
  return dbPromise
}

async function idbGet(key: string): Promise<StoredDeviceAuthRecord | null> {
  if (typeof indexedDB === "undefined") return null
  const db = await getDb()
  return new Promise((resolve, reject) => {
    const req = db.transaction(STORE_NAME, "readonly").objectStore(STORE_NAME).get(key)
    req.onsuccess = () => resolve((req.result as StoredDeviceAuthRecord | undefined) ?? null)
    req.onerror = () => reject(req.error ?? new Error("Failed reading device identity"))
  })
}

async function idbWrite(op: (store: IDBObjectStore) => void): Promise<void> {
  if (typeof indexedDB === "undefined") return
  const db = await getDb()
  return new Promise((resolve, reject) => {
    const tx = db.transaction(STORE_NAME, "readwrite")
    op(tx.objectStore(STORE_NAME))
    tx.oncomplete = () => resolve()
    tx.onerror = () => reject(tx.error ?? new Error("Failed writing device identity"))
  })
}

async function readStoredDeviceRecord(ownerUserId?: string | null): Promise<StoredDeviceAuthRecord | null> {
  const epoch = getOwnerAccountEpoch()
  const key = recordKey(ownerUserId)
  if (cachedRecordsByKey.has(key)) return cachedRecordsByKey.get(key) ?? null
  const rec = await idbGet(key)
  if (epoch !== getOwnerAccountEpoch()) return null
  cachedRecordsByKey.set(key, rec)
  if (rec?.ownerUserId) setDeviceCertHint(rec.ownerUserId, Boolean(rec.cert && rec.ownerRootPubKey))
  return rec
}

async function writeStoredDeviceRecord(rec: StoredDeviceAuthRecord, ownerUserId?: string | null): Promise<void> {
  const epoch = getOwnerAccountEpoch()
  const targetOwner = rec.ownerUserId?.trim() || ownerUserId?.trim() || getActiveOwnerUserId()
  const key = recordKey(targetOwner)
  await idbWrite((s) => s.put(rec, key))
  if (epoch !== getOwnerAccountEpoch()) return
  cachedRecordsByKey.set(key, rec)
  if (targetOwner) {
    rememberActiveOwnerUserId(targetOwner)
    setDeviceCertHint(targetOwner, Boolean(rec.cert && rec.ownerRootPubKey))
  }
}

export async function clearAllStoredDeviceAuth(expectedEpoch?: number): Promise<void> {
  if (expectedEpoch !== undefined && getOwnerAccountEpoch() !== expectedEpoch) return
  cachedRecordsByKey.clear()
  try {
    if (typeof localStorage !== "undefined") {
      const staleKeys: string[] = []
      for (let i = 0; i < localStorage.length; i += 1) {
        const k = localStorage.key(i)
        if (k?.startsWith("alook:owner-device-cert-present:")) staleKeys.push(k)
      }
      for (const k of staleKeys) localStorage.removeItem(k)
    }
  } catch { /* storage unavailable */ }
  if (typeof indexedDB === "undefined") return
  await idbWrite((s) => s.clear()).catch(() => undefined)
}

export async function clearStoredDeviceCert(ownerUserId?: string | null): Promise<void> {
  const targetOwner = ownerUserId?.trim() || getActiveOwnerUserId()
  const key = recordKey(targetOwner)
  const existing = await readStoredDeviceRecord(targetOwner).catch(() => null)
  if (targetOwner) setDeviceCertHint(targetOwner, false)
  if (!existing) {
    cachedRecordsByKey.delete(key)
    return
  }
  const { cert: _cert, ownerRootPubKey: _root, ...rest } = existing
  const cleaned: StoredDeviceAuthRecord = { ...rest, minRevocationRev: 0 }
  cachedRecordsByKey.set(key, cleaned)
  if (typeof indexedDB !== "undefined") {
    await idbWrite((s) => s.put(cleaned, key)).catch(() => undefined)
  }
}

export async function getStoredDeviceAuth(ownerUserId?: string | null): Promise<StoredDeviceAuthSummary | null> {
  const rec = await readStoredDeviceRecord(ownerUserId)
  if (!rec) return null
  const { privateKey: _priv, publicKey: _pub, ...summary } = rec
  return summary
}

async function ensureLocalDeviceIdentity(
  deviceLabel: string, ownerUserId?: string | null,
): Promise<StoredDeviceAuthRecord> {
  const trimmedLabel = deviceLabel.trim()
  if (!trimmedLabel) throw new Error("Device label is required")
  const cleanOwner = ownerUserId?.trim() || getActiveOwnerUserId() || undefined
  const existing = await readStoredDeviceRecord(cleanOwner)
  if (existing) {
    if (existing.deviceLabel === trimmedLabel) return existing
    const updated = { ...existing, deviceLabel: trimmedLabel }
    await writeStoredDeviceRecord(updated, cleanOwner)
    return updated
  }
  if (!(await isWebCryptoEd25519Supported())) throw new Error("WebCrypto Ed25519 is not supported in this browser")
  const kp = await crypto.subtle.generateKey("Ed25519", false, ["sign", "verify"]) as CryptoKeyPair
  const rawPub = new Uint8Array(await crypto.subtle.exportKey("raw", kp.publicKey))
  const rec: StoredDeviceAuthRecord = {
    deviceId: `dev_${randomBase64Url(12)}`, deviceKeyId: await computeOwnerKeyId(rawPub),
    devicePubKey: bytesToBase64Url(rawPub), deviceLabel: trimmedLabel,
    privateKey: kp.privateKey, publicKey: kp.publicKey,
    ...(cleanOwner ? { ownerUserId: cleanOwner } : {}), minRevocationRev: 0,
  }
  await writeStoredDeviceRecord(rec, cleanOwner)
  return rec
}

async function verifyDeviceCert(
  cert: OwnerDeviceCert, expectedOwnerRootPubKey: string, nowMs = Date.now(),
): Promise<boolean> {
  const parsed = OwnerDeviceCertSchema.safeParse(cert)
  if (!parsed.success || !OWNER_ED25519_PUBKEY_RE.test(expectedOwnerRootPubKey)) return false
  const c = parsed.data
  const rootBytes = base64UrlToBytes(expectedOwnerRootPubKey)
  const devBytes = base64UrlToBytes(c.devicePubKey)
  if (!rootBytes || !devBytes) return false
  const [issuerKeyId, computedDevId] = await Promise.all([computeOwnerKeyId(rootBytes), computeOwnerKeyId(devBytes)])
  const check = validateOwnerCertStructure(
    c, { ownerUserId: c.ownerUserId, pubKey: c.devicePubKey, keyId: computedDevId, issuerKeyId }, nowMs,
  )
  if (!check.ok || c.expiresAt <= nowMs) return false
  const { issuerSig, ...unsigned } = c
  const input = buildOwnerSigningInput(OWNER_AUTH_CERT_DOMAIN, unsigned)
  return verifyEd25519Signature(expectedOwnerRootPubKey, input, issuerSig)
}

function settlePending(requestId: string): void {
  const entry = pendingRequests.get(requestId)
  if (!entry) return
  clearTimeout(entry.timer)
  pendingRequests.delete(requestId)
}

registerOwnerCacheClearer(() => {
  cachedRecordsByKey.clear()
  const entries = [...pendingRequests.values()]
  pendingRequests.clear()
  for (const req of entries) {
    clearTimeout(req.timer)
    req.reject(new Error("Account session changed"))
  }
})
registerAccountStorageResetListener(() => { void clearAllStoredDeviceAuth() })

function registerPending(
  requestId: string, timeoutMs: number, timeoutMessage: string,
  meta: Omit<PendingRequest, "resolve" | "reject" | "timer">,
  resolve: (o: DeviceApprovalOutcome) => void, reject: (e: Error) => void,
): void {
  const timer = setTimeout(() => {
    settlePending(requestId)
    reject(new Error(timeoutMessage))
  }, timeoutMs)
  pendingRequests.set(requestId, {
    ...meta, timer,
    resolve: (out) => {
      settlePending(requestId)
      resolve(out)
    },
    reject: (err) => {
      settlePending(requestId)
      reject(err)
    },
  })
}

export function requestDeviceApproval(
  sendWs: (frame: OwnerDeviceWsFrame) => void,
  options: {
    deviceLabel: string; ownerUserId?: string; allowedScopes?: OwnerCertAllowedScopes
    onChallenge?: (info: DeviceChallengeInfo) => void
    onWrongCode?: (attemptsLeft: number) => void
    onStatus?: (status: StatusFrame["status"]) => void; timeoutMs?: number
  },
): DeviceApprovalHandle {
  const requestId = `req_${randomBase64Url(12)}`
  const expectedOwner = options.ownerUserId?.trim() || getActiveOwnerUserId() || undefined
  const requestedScopes: OwnerCertAllowedScopes = options.allowedScopes ?? OWNER_ALL_DELEGATABLE_SCOPES
  let settled = false
  let rejectPromise!: (err: Error) => void

  const promise = new Promise<DeviceApprovalOutcome>((resolve, reject) => {
    rejectPromise = reject
    const ok = (out: DeviceApprovalOutcome) => {
      settled = true
      resolve(out)
    }
    const fail = (err: Error) => {
      if (settled) return
      settled = true
      reject(err)
    }
    void ensureLocalDeviceIdentity(options.deviceLabel, expectedOwner)
      .then((rec) => {
        if (settled) return
        registerPending(
          requestId, options.timeoutMs ?? DEFAULT_APPROVAL_TIMEOUT_MS, "Device approval request timed out",
          {
            kind: "pair", ownerUserId: expectedOwner, deviceLabel: rec.deviceLabel,
            devicePubKey: rec.devicePubKey, deviceKeyId: rec.deviceKeyId,
            privateKey: rec.privateKey, requestedScopes, sendWs,
            onChallenge: options.onChallenge, onWrongCode: options.onWrongCode, onStatus: options.onStatus,
          },
          ok, fail,
        )
        sendWs({
          type: "owner_device:request", requestId, kind: "pair",
          deviceLabel: rec.deviceLabel, requestedScopes,
        })
      })
      .catch((err) => fail(err instanceof Error ? err : new Error("Device approval failed")))
  })

  return {
    requestId, promise,
    submitCode: async (rawCode: string) => {
      const req = pendingRequests.get(requestId)
      if (!req || req.kind !== "pair" || !req.challenge) {
        throw new Error("OWNER_PAIR_NOT_READY")
      }
      if (req.submitting) return
      req.submitting = true
      try {
        const digits = rawCode.replace(/\D/g, "")
        if (!/^\d{6}$/.test(digits)) throw new Error("OWNER_PAIR_INVALID_CODE")
        const ownerId = req.ownerUserId || getActiveOwnerUserId() || ""
        if (!ownerId) throw new Error("OWNER_CHALLENGE_NO_OWNER")
        const pABytes = base64UrlToBytes(req.challenge.pakeA)
        if (!pABytes || pABytes.length !== 65) throw new Error("OWNER_CHALLENGE_PAKE_INVALID")
        const w = await deriveSpake2PasswordScalar(digits, requestId, ownerId)
        const ctx = buildSpake2PairingContext({
          ownerUserId: ownerId, rootKeyId: req.challenge.rootKeyId, requestId,
        })
        const { pB, KcA, KcB } = await spake2FinishB({ w, pA: pABytes, ...ctx })
        const confirmB = await computePairingConfirmB(KcB, {
          requestId, devicePubKey: req.devicePubKey, deviceLabel: req.deviceLabel,
        })
        if (pendingRequests.get(requestId) !== req) return
        req.pendingKcA = KcA
        sendWs({
          type: "owner_device:submit", requestId,
          devicePubKey: req.devicePubKey, deviceKeyId: req.deviceKeyId,
          deviceLabel: req.deviceLabel, pakeB: bytesToBase64Url(pB), confirmB,
        })
      } catch (err) {
        req.submitting = false
        throw err
      }
    },
    cancel: () => {
      if (settled) return
      settled = true
      settlePending(requestId)
      try { sendWs({ type: "owner_device:reject", requestId, reason: "cancelled" }) } catch { /* best-effort */ }
      rejectPromise(new Error("Device approval cancelled"))
    },
  }
}

async function handleChallengeFrame(frame: ChallengeFrame, req: PendingRequest): Promise<void> {
  if (req.challengeReceived) return
  req.challengeReceived = true
  if (req.kind !== "pair") return req.reject(new Error("OWNER_CHALLENGE_UNEXPECTED"))
  if (!OWNER_ED25519_PUBKEY_RE.test(frame.ownerRootPubKey)) {
    return req.reject(new Error("OWNER_CHALLENGE_ROOT_INVALID"))
  }
  const rootBytes = base64UrlToBytes(frame.ownerRootPubKey)
  if (!rootBytes || frame.rootKeyId !== await computeOwnerKeyId(rootBytes)) {
    return req.reject(new Error("OWNER_CHALLENGE_KEYID_MISMATCH"))
  }
  if (!frame.pakeA) return req.reject(new Error("OWNER_CHALLENGE_PAKE_MISSING"))
  req.challenge = {
    ownerRootPubKey: frame.ownerRootPubKey, rootKeyId: frame.rootKeyId, pakeA: frame.pakeA,
  }
  req.onChallenge?.({
    requestId: frame.requestId, ownerRootPubKey: frame.ownerRootPubKey,
    rootKeyId: frame.rootKeyId, pakeA: frame.pakeA, desktopLabel: frame.desktopLabel,
  })
}

function scopesMatch(a: OwnerCertAllowedScopes, b: OwnerCertAllowedScopes): boolean {
  if (a === "all_delegatable" || b === "all_delegatable") return a === b
  if (a.length !== b.length) return false
  const sa = [...a].sort()
  const sb = [...b].sort()
  return sa.every((s, i) => s === sb[i])
}

async function handleApproveFrame(frame: ApproveFrame, req: PendingRequest): Promise<void> {
  const expectedRoot = req.kind === "pair" ? req.challenge?.ownerRootPubKey : req.pinnedRootPubKey
  if (!expectedRoot || frame.ownerRootPubKey !== expectedRoot) return req.reject(new Error("OWNER_CERT_ROOT_MISMATCH"))
  if (req.kind === "pair") {
    if (!req.pendingKcA || !frame.confirmA || !req.challenge) {
      return req.reject(new Error("OWNER_PAIR_CONFIRM_MISSING"))
    }
    const expectedConfirmA = await computePairingConfirmA(req.pendingKcA, {
      requestId: frame.requestId, devicePubKey: req.devicePubKey, rootKeyId: req.challenge.rootKeyId,
    })
    if (!timingSafeEqualStrings(expectedConfirmA, frame.confirmA)) {
      return req.reject(new Error("OWNER_PAIR_CONFIRM_INVALID"))
    }
  }
  const wrongUser = req.kind === "renew"
    ? (!req.ownerUserId || frame.cert.ownerUserId !== req.ownerUserId)
    : Boolean(req.ownerUserId && frame.cert.ownerUserId !== req.ownerUserId)
  if (wrongUser) return req.reject(new Error("OWNER_CERT_USER_MISMATCH"))
  if (frame.cert.devicePubKey !== req.devicePubKey || frame.cert.deviceKeyId !== req.deviceKeyId) {
    return req.reject(new Error("OWNER_CERT_DEVICE_MISMATCH"))
  }
  if (!scopesMatch(frame.cert.allowedScopes, req.requestedScopes)) {
    return req.reject(new Error("OWNER_CERT_SCOPE_MISMATCH"))
  }
  if (!(await verifyDeviceCert(frame.cert, expectedRoot))) return req.reject(new Error("OWNER_CERT_SIG_INVALID"))
  const rec = await readStoredDeviceRecord(req.ownerUserId)
  if (!rec || rec.deviceKeyId !== req.deviceKeyId) return req.reject(new Error("Local device identity missing"))
  if (req.kind === "renew" && rec.ownerUserId !== frame.cert.ownerUserId) {
    return req.reject(new Error("OWNER_CERT_USER_MISMATCH"))
  }
  const minRevocationRev = Math.max(rec.minRevocationRev, frame.minRevocationRev ?? 0)
  await writeStoredDeviceRecord(
    { ...rec, ownerUserId: frame.cert.ownerUserId, ownerRootPubKey: expectedRoot, cert: frame.cert, minRevocationRev },
    frame.cert.ownerUserId,
  )
  req.resolve({ cert: frame.cert, ownerRootPubKey: expectedRoot, minRevocationRev })
}

export async function handleOwnerDeviceWsFrame(frame: OwnerDeviceWsFrame): Promise<boolean> {
  const req = pendingRequests.get(frame.requestId)
  if (!req) return false
  if (frame.type === "owner_device:challenge") await handleChallengeFrame(frame, req)
  else if (frame.type === "owner_device:approve") await handleApproveFrame(frame, req)
  else if (frame.type === "owner_device:reject") {
    if (frame.reason === "wrong_code" && (frame.attemptsLeft ?? 0) > 0) {
      req.pendingKcA = undefined
      req.submitting = false
      req.onWrongCode?.(frame.attemptsLeft ?? 0)
      return true
    }
    req.reject(new Error(`Device request rejected (${frame.reason ?? "denied"})`))
  } else if (frame.type === "owner_device:status") {
    req.onStatus?.(frame.status)
    if (frame.status === "desktop_offline" || frame.status === "expired" || frame.status === "rate_limited") {
      req.reject(new Error(`Device request status: ${frame.status}`))
    }
  } else return false
  return true
}

export async function maybeSilentRenewCert(
  sendWs: (frame: OwnerDeviceWsFrame) => void,
  options?: { ownerUserId?: string; nowMs?: number; timeoutMs?: number },
): Promise<SilentRenewOutcome> {
  const targetOwner = options?.ownerUserId?.trim() || getActiveOwnerUserId()
  if (!targetOwner) return { status: "skipped", reason: "no_owner" }
  const rec = await readStoredDeviceRecord(targetOwner)
  const nowMs = options?.nowMs ?? Date.now()
  if (!rec?.cert || !rec.ownerRootPubKey || rec.ownerUserId !== targetOwner) {
    return { status: "skipped", reason: "no_cert" }
  }
  if (rec.cert.expiresAt <= nowMs) {
    setDeviceCertHint(targetOwner, false)
    emitOwnerAuthRequired({ kind: "control", scope: "owner:inventory", pathname: "/c/me/privacy?tab=devices" })
    return { status: "skipped", reason: "expired" }
  }
  if (nowMs >= rec.cert.maxLifetimeExp) {
    setDeviceCertHint(targetOwner, false)
    emitOwnerAuthRequired({ kind: "control", scope: "owner:inventory", pathname: "/c/me/privacy?tab=devices" })
    return { status: "skipped", reason: "lifetime_exceeded" }
  }
  if (rec.cert.expiresAt - nowMs >= RENEW_WINDOW_MS) return { status: "skipped", reason: "not_due" }

  const requestId = `ren_${randomBase64Url(12)}`
  const nonce = randomBase64Url(16)
  const renewPopSig = await signEd25519(rec.privateKey, buildOwnerSigningInput(OWNER_AUTH_RENEW_DOMAIN, {
    v: 1, ownerUserId: rec.cert.ownerUserId, deviceKeyId: rec.deviceKeyId, iat: nowMs, nonce,
  }))
  try {
    const outcome = await new Promise<DeviceApprovalOutcome>((resolve, reject) => {
      registerPending(
        requestId, options?.timeoutMs ?? 15_000, "Silent device cert renewal timed out",
        {
          kind: "renew", ownerUserId: targetOwner, deviceLabel: rec.deviceLabel,
          devicePubKey: rec.devicePubKey, deviceKeyId: rec.deviceKeyId,
          privateKey: rec.privateKey, requestedScopes: rec.cert!.allowedScopes,
          pinnedRootPubKey: rec.ownerRootPubKey,
        },
        resolve, reject,
      )
      sendWs({
        type: "owner_device:request", requestId, kind: "renew", devicePubKey: rec.devicePubKey,
        deviceKeyId: rec.deviceKeyId, deviceLabel: rec.deviceLabel, currentCert: rec.cert,
        renewPopSig, iat: nowMs, nonce,
      })
    })
    return { status: "renewed", cert: outcome.cert, minRevocationRev: outcome.minRevocationRev }
  } catch (error) {
    if (error instanceof Error && error.message.includes("(revoked)")) {
      await clearStoredDeviceCert(targetOwner)
      emitOwnerAuthRequired({ kind: "control", scope: "owner:inventory", pathname: "/c/me/privacy?tab=devices" })
    }
    trackAnalyticsEvent({
      kind: "operation", name: "owner_auth.device_renew", outcome: "error", errorCode: "renew_failed",
    })
    throw error
  }
}

export async function signEnvelopeWithDeviceCert(input: {
  ownerUserId?: string; scope: OwnerAuthScope; machineId?: string
  payload: unknown; minRevocationRev?: number; nowMs?: number
}): Promise<OwnerAuthEnvelope | null> {
  const nowMs = input.nowMs ?? Date.now()
  const expectedOwner = input.ownerUserId?.trim() || getActiveOwnerUserId()
  if (!expectedOwner) return null
  const rec = await readStoredDeviceRecord(expectedOwner)
  if (!rec?.cert || rec.ownerUserId !== expectedOwner || rec.cert.ownerUserId !== expectedOwner
    || rec.cert.expiresAt <= nowMs || !isScopeAllowedByCert(rec.cert.allowedScopes, input.scope)) return null
  const nonce = randomBase64Url(16)
  const isMsg = input.scope === "message:send"
  const exp = isMsg ? undefined : nowMs + OWNER_AUTH_EPHEMERAL_MAX_TTL_MS
  const payloadHash = await computeOwnerPayloadHash(input.payload)
  const minRev = input.minRevocationRev ?? (rec.minRevocationRev > 0 ? rec.minRevocationRev : undefined)
  const domain = isMsg ? OWNER_AUTH_MSG_DOMAIN : OWNER_AUTH_CTRL_DOMAIN
  const sig = await signEd25519(rec.privateKey, buildOwnerSigningInput(domain, {
    v: 1, keyId: rec.deviceKeyId, ownerUserId: expectedOwner,
    ...(input.machineId ? { machineId: input.machineId } : {}), scope: input.scope, nonce, iat: nowMs,
    ...(exp !== undefined ? { exp } : {}), payloadHash, ...(minRev !== undefined ? { minRevocationRev: minRev } : {}),
  }))
  const parsed = OwnerAuthEnvelopeSchema.safeParse({
    v: 1, alg: "ed25519", keyId: rec.deviceKeyId, pubKey: rec.devicePubKey, cert: rec.cert,
    ...(minRev !== undefined ? { minRevocationRev: minRev } : {}), ownerUserId: expectedOwner,
    ...(input.machineId ? { machineId: input.machineId } : {}), scope: input.scope, nonce, iat: nowMs,
    ...(exp !== undefined ? { exp } : {}), payloadHash, sig,
  })
  return parsed.success ? parsed.data : null
}

export function resetDeviceAuthForTest(): void {
  ed25519SupportCache = null
  for (const req of pendingRequests.values()) clearTimeout(req.timer)
  pendingRequests.clear()
  cachedRecordsByKey.clear()
  if (dbPromise) {
    void dbPromise.then((db) => db.close()).catch(() => {})
    dbPromise = null
  }
  resetOwnerStubForTest()
}
