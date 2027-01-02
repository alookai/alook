import {
  OWNER_ALL_DELEGATABLE_SCOPES, OWNER_AUTH_BOT_ATTEST_DOMAIN, OWNER_AUTH_CTRL_DOMAIN,
  OWNER_AUTH_EPHEMERAL_MAX_TTL_MS, OWNER_AUTH_MSG_DOMAIN, OWNER_AUTH_RENEW_DOMAIN,
  OWNER_ED25519_PUBKEY_RE, OWNER_PAIR_SESSION_TTL_MS, OwnerAuthEnvelopeSchema,
  OwnerDeviceCertSchema, base64UrlToBytes, buildOwnerSigningInput, bytesToBase64Url,
  computeOwnerKeyId, computeOwnerPayloadHash, computeQrCertRespMac, createSpake2Submit,
  isBotMessageCertScopes, isScopeAllowedByCert, verifyOwnerDeviceCert, verifyQrCertMac,
  verifySpake2ConfirmA, type OwnerAuthEnvelope, type OwnerAuthScope,
  type OwnerCertAllowedScopes, type OwnerDeviceCert, type OwnerDeviceWsFrame,
} from "@alook/shared/owner-auth"
import { registerAccountStorageResetListener } from "@/lib/account-storage-reset"
import { trackAnalyticsEvent } from "@/lib/analytics-foundation"
import { readSessionOwnerHandle } from "@/lib/community/messages/owner-message-sign-context"
import {
  clearStoredCertHints, emitOwnerAuthRequired, getActiveOwnerUserId, getOwnerAccountEpoch,
  hasAuthorizedDeviceCertHint, registerOwnerCacheClearer, rememberActiveOwnerUserId,
  resetOwnerStubForTest, setDeviceCertHint,
} from "./egress-stub"
import {
  clearMobileNativeDevice, isMobileNativeOwnerAuthAvailable, loadOrCreateMobileNativeDevice,
  resetMobileNativeStoreForTest, saveMobileNativeDeviceCert, signWithMobileNativeDevice,
} from "./mobile-native-store"

type ApproveFrame = Extract<OwnerDeviceWsFrame, { type: "owner_device:approve" }>
type ChallengeFrame = Extract<OwnerDeviceWsFrame, { type: "owner_device:challenge" }>
type StatusFrame = Extract<OwnerDeviceWsFrame, { type: "owner_device:status" }>

const DB_NAME = "alook-owner-device-auth"
const DB_VERSION = 3
const STORE_NAME = "device_identity"
const PENDING_PREFIX = "pending:"
const PENDING_TTL_MS = 10 * 60_000
const RENEW_WINDOW_MS = 7 * 86_400_000
const DEFAULT_APPROVAL_TIMEOUT_MS = OWNER_PAIR_SESSION_TTL_MS
export const OWNER_DEVICE_AUTH_BROADCAST_CHANNEL = "alook:owner-device-auth"

type StoredDeviceAuthRecord = {
  deviceId: string; deviceKeyId: string; devicePubKey: string; deviceLabel: string
  privateKey?: CryptoKey; publicKey?: CryptoKey; storageKind?: "idb" | "native"
  ownerUserId?: string; ownerRootPubKey?: string; cert?: OwnerDeviceCert; minRevocationRev: number
  createdAt?: number
}
export type StoredDeviceAuthSummary = Omit<StoredDeviceAuthRecord, "privateKey" | "publicKey" | "storageKind">
type DeviceChallengeInfo = {
  requestId: string; ownerRootPubKey: string; rootKeyId: string; pakeA: string; desktopLabel?: string
}
type DeviceApprovalOutcome = { cert: OwnerDeviceCert; ownerRootPubKey: string; minRevocationRev: number }
export type DeviceApprovalHandle = {
  requestId: string
  promise: Promise<DeviceApprovalOutcome>
  submitCode: (code: string) => Promise<void>
  cancel: () => void
}
type SilentRenewOutcome =
  | { status: "renewed"; cert: OwnerDeviceCert; minRevocationRev: number }
  | { status: "skipped"; reason: string }

export const isStoredDeviceCertUnexpired = (
  rec: StoredDeviceAuthSummary | null | undefined,
  nowMs = Date.now(),
): boolean => Boolean(rec?.cert && rec.ownerRootPubKey && rec.cert.expiresAt > nowMs)

type PendingRequest = {
  kind: "pair" | "renew" | "bot_attest"; ownerUserId?: string; deviceLabel: string
  devicePubKey: string; deviceKeyId: string; privateKey?: CryptoKey; storageKind?: "idb" | "native"
  requestedScopes: OwnerCertAllowedScopes; pinnedRootPubKey?: string; challengeReceived?: boolean
  sendWs?: (frame: OwnerDeviceWsFrame) => void
  challenge?: { ownerRootPubKey: string; rootKeyId: string; pakeA: string }
  pendingKcA?: Uint8Array
  submitting?: boolean
  onChallenge?: (info: DeviceChallengeInfo) => void
  onWrongCode?: (attemptsLeft: number) => void
  onStatus?: (status: StatusFrame["status"]) => void
  resolve: (outcome: DeviceApprovalOutcome) => void; reject: (err: Error) => void
  timeoutMs: number; timeoutMessage: string
  timer: ReturnType<typeof setTimeout>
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

async function signWithRecord(
  rec: Pick<StoredDeviceAuthRecord, "privateKey" | "storageKind" | "ownerUserId">, input: string,
): Promise<string> {
  if (rec.storageKind === "native" && rec.ownerUserId) {
    const sig = await signWithMobileNativeDevice(rec.ownerUserId, input)
    if (sig) return sig
    throw new Error("Mobile native keystore signing failed")
  }
  if (!rec.privateKey) throw new Error("Local device signing key unavailable")
  return signEd25519(rec.privateKey, input)
}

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

const loadNative = (ownerUserId: string, create: boolean, deviceLabel?: string) => loadOrCreateMobileNativeDevice({
  ownerUserId, ownerHandle: readSessionOwnerHandle(ownerUserId) ?? undefined, create,
  ...(deviceLabel ? { deviceLabel } : {}),
})

async function readStoredDeviceRecord(ownerUserId?: string | null): Promise<StoredDeviceAuthRecord | null> {
  const epoch = getOwnerAccountEpoch()
  const cleanOwner = ownerUserId?.trim() || getActiveOwnerUserId() || ""
  const key = recordKey(cleanOwner)
  if (cachedRecordsByKey.has(key)) {
    const hit = cachedRecordsByKey.get(key) ?? null
    if (hit !== null || !hasAuthorizedDeviceCertHint(cleanOwner)) return hit
  }
  let rec: StoredDeviceAuthRecord | null = null
  if (cleanOwner && isMobileNativeOwnerAuthAvailable()) {
    const native = await loadNative(cleanOwner, false)
    if (epoch !== getOwnerAccountEpoch()) return null
    const legacy = native?.cert ? null : await idbGet(key).catch(() => null)
    if (epoch !== getOwnerAccountEpoch()) return null
    rec = native?.cert ? { ...native, storageKind: "native" }
      : legacy?.cert && isStoredDeviceCertUnexpired(legacy) ? { ...legacy, storageKind: "idb" }
        : native ? { ...native, storageKind: "native" } : legacy
  } else {
    rec = await idbGet(key)
    if (epoch !== getOwnerAccountEpoch()) return null
  }
  cachedRecordsByKey.set(key, rec)
  if (rec?.ownerUserId) setDeviceCertHint(rec.ownerUserId, Boolean(rec.cert && rec.ownerRootPubKey))
  return rec
}

export function invalidateStoredDeviceAuthCache(ownerUserId?: string | null): void {
  if (ownerUserId === undefined || ownerUserId === null) {
    cachedRecordsByKey.clear()
    return
  }
  cachedRecordsByKey.delete(recordKey(ownerUserId))
}

function broadcastCrossTabCertUpdate(ownerUserId: string): void {
  if (typeof BroadcastChannel === "undefined") return
  try {
    const bc = new BroadcastChannel(OWNER_DEVICE_AUTH_BROADCAST_CHANNEL)
    bc.postMessage({ type: "cert_updated", ownerUserId })
    bc.close()
  } catch { /* BroadcastChannel unavailable */ }
}

async function writeStoredDeviceRecord(rec: StoredDeviceAuthRecord, ownerUserId?: string | null): Promise<void> {
  const epoch = getOwnerAccountEpoch()
  const targetOwner = rec.ownerUserId?.trim() || ownerUserId?.trim() || getActiveOwnerUserId()
  const key = recordKey(targetOwner)
  if (rec.storageKind === "native" && targetOwner) {
    if (rec.cert && rec.ownerRootPubKey && !(await saveMobileNativeDeviceCert({
      ownerUserId: targetOwner, ownerRootPubKey: rec.ownerRootPubKey, cert: rec.cert,
      minRevocationRev: rec.minRevocationRev, deviceLabel: rec.deviceLabel,
      ownerHandle: readSessionOwnerHandle(targetOwner) ?? undefined,
    }))) throw new Error("Failed persisting mobile native device certificate")
  } else await idbWrite((s) => s.put(rec, key))
  if (epoch !== getOwnerAccountEpoch()) return
  cachedRecordsByKey.set(key, rec)
  if (targetOwner) {
    rememberActiveOwnerUserId(targetOwner)
    const hasCert = Boolean(rec.cert && rec.ownerRootPubKey)
    setDeviceCertHint(targetOwner, hasCert)
    if (hasCert) broadcastCrossTabCertUpdate(targetOwner)
  }
}

export async function clearAllStoredDeviceAuth(expectedEpoch?: number): Promise<void> {
  if (expectedEpoch !== undefined && getOwnerAccountEpoch() !== expectedEpoch) return
  cachedRecordsByKey.clear()
  clearStoredCertHints()
  await clearMobileNativeDevice(undefined, false)
  if (typeof indexedDB !== "undefined") await idbWrite((s) => s.clear()).catch(() => undefined)
}

export async function clearStoredDeviceCert(ownerUserId?: string | null): Promise<void> {
  const targetOwner = ownerUserId?.trim() || getActiveOwnerUserId()
  const key = recordKey(targetOwner)
  const existing = await readStoredDeviceRecord(targetOwner).catch(() => null)
  if (targetOwner) {
    setDeviceCertHint(targetOwner, false)
    await clearMobileNativeDevice(targetOwner, true)
  }
  const legacy = typeof indexedDB !== "undefined" ? await idbGet(key).catch(() => null) : null
  if (legacy) {
    const { cert: _c, ownerRootPubKey: _r, storageKind: _k, ...idbRest } = legacy
    await idbWrite((s) => s.put({ ...idbRest, minRevocationRev: 0 }, key)).catch(() => undefined)
  }
  if (!existing) {
    cachedRecordsByKey.delete(key)
    return
  }
  const { cert: _cert, ownerRootPubKey: _root, ...rest } = existing
  cachedRecordsByKey.set(key, { ...rest, minRevocationRev: 0 })
}

export async function getStoredDeviceAuth(ownerUserId?: string | null): Promise<StoredDeviceAuthSummary | null> {
  const rec = await readStoredDeviceRecord(ownerUserId)
  if (!rec) return null
  const { privateKey: _priv, publicKey: _pub, storageKind: _kind, ...summary } = rec
  return summary
}

async function generateDeviceIdentityRecord(
  deviceLabel: string,
  ownerUserId?: string,
): Promise<StoredDeviceAuthRecord> {
  const kp = await crypto.subtle.generateKey("Ed25519", false, ["sign", "verify"]) as CryptoKeyPair
  const rawPub = new Uint8Array(await crypto.subtle.exportKey("raw", kp.publicKey))
  return {
    deviceId: `dev_${randomBase64Url(12)}`,
    deviceKeyId: await computeOwnerKeyId(rawPub),
    devicePubKey: bytesToBase64Url(rawPub),
    deviceLabel,
    privateKey: kp.privateKey,
    publicKey: kp.publicKey,
    storageKind: "idb",
    ...(ownerUserId ? { ownerUserId } : {}),
    minRevocationRev: 0,
  }
}

const pendingKey = (deviceKeyId: string): string => `${PENDING_PREFIX}${deviceKeyId}`

async function pruneStalePendingRecords(nowMs = Date.now()): Promise<void> {
  if (typeof indexedDB === "undefined") return
  try {
    const db = await getDb()
    await new Promise<void>((resolve) => {
      const tx = db.transaction(STORE_NAME, "readwrite")
      const store = tx.objectStore(STORE_NAME)
      const cursorFn = (store as { openCursor?: () => IDBRequest<IDBCursorWithValue | null> }).openCursor
      if (typeof cursorFn !== "function") {
        resolve()
        return
      }
      const req = cursorFn.call(store)
      req.onsuccess = () => {
        const cursor = req.result
        if (!cursor) return
        const k = typeof cursor.key === "string" ? cursor.key : ""
        const val = cursor.value as StoredDeviceAuthRecord | undefined
        if (k.startsWith(PENDING_PREFIX) && nowMs - (val?.createdAt ?? 0) > PENDING_TTL_MS) {
          cachedRecordsByKey.delete(k)
          cursor.delete()
        }
        cursor.continue()
      }
      tx.oncomplete = () => resolve()
      tx.onerror = () => resolve()
    })
  } catch {
    // Best-effort stale pending cleanup.
  }
}

export async function preparePendingDeviceIdentity(
  deviceLabel: string,
): Promise<{ devicePubKey: string; deviceKeyId: string; deviceLabel: string } | null> {
  const trimmedLabel = deviceLabel.trim()
  if (!trimmedLabel || typeof indexedDB === "undefined" || !(await isWebCryptoEd25519Supported())) {
    return null
  }
  const rec: StoredDeviceAuthRecord = {
    ...(await generateDeviceIdentityRecord(trimmedLabel)),
    createdAt: Date.now(),
  }
  const key = pendingKey(rec.deviceKeyId)
  await idbWrite((s) => s.put(rec, key))
  cachedRecordsByKey.set(key, rec)
  void pruneStalePendingRecords()
  return { devicePubKey: rec.devicePubKey, deviceKeyId: rec.deviceKeyId, deviceLabel: rec.deviceLabel }
}

export async function discardPendingDeviceIdentity(deviceKeyId?: string | null): Promise<void> {
  const cleanId = deviceKeyId?.trim()
  if (!cleanId) return
  const key = pendingKey(cleanId)
  cachedRecordsByKey.delete(key)
  if (typeof indexedDB !== "undefined") {
    await idbWrite((s) => s.delete(key)).catch(() => {})
  }
}

export async function installPendingDeviceCert(input: {
  cert: OwnerDeviceCert
  ownerRootPubKey: string
  respMac: string
  qrSecret: string
  qrToken: string
  expectedOwnerUserId: string
  expectedDeviceKeyId: string
  expectedDevicePubKey: string
  minRevocationRev?: number
}): Promise<{ ok: true; ownerUserId: string; deviceKeyId: string } | { ok: false; errorCode: string }> {
  const parsedCert = OwnerDeviceCertSchema.safeParse(input.cert)
  if (!parsedCert.success || !OWNER_ED25519_PUBKEY_RE.test(input.ownerRootPubKey)) {
    return { ok: false, errorCode: "cert_malformed" }
  }
  const cert = parsedCert.data
  if (isBotMessageCertScopes(cert.allowedScopes)) {
    return { ok: false, errorCode: "cert_scope_invalid" }
  }
  const expectedOwner = input.expectedOwnerUserId.trim()
  if (!expectedOwner || cert.ownerUserId !== expectedOwner) {
    return { ok: false, errorCode: "cert_owner_mismatch" }
  }
  const key = pendingKey(input.expectedDeviceKeyId)
  const rec = cachedRecordsByKey.get(key) ?? await idbGet(key)
  if (!rec || rec.devicePubKey !== input.expectedDevicePubKey || rec.deviceKeyId !== input.expectedDeviceKeyId) {
    return { ok: false, errorCode: "pending_key_missing" }
  }
  if (cert.devicePubKey !== rec.devicePubKey || cert.deviceKeyId !== rec.deviceKeyId) {
    return { ok: false, errorCode: "cert_pubkey_mismatch" }
  }
  const expectedRespMac = await computeQrCertRespMac(input.qrSecret, {
    qrToken: input.qrToken,
    ownerRootPubKey: input.ownerRootPubKey,
    ownerUserId: expectedOwner,
    devicePubKey: rec.devicePubKey,
    minRevocationRev: input.minRevocationRev ?? 0,
  }).catch(() => "")
  if (!verifyQrCertMac(expectedRespMac, input.respMac)) {
    return { ok: false, errorCode: "cert_resp_mac_invalid" }
  }
  const valid = await verifyOwnerDeviceCert(cert, input.ownerRootPubKey, {
    ownerUserId: expectedOwner,
    pubKey: rec.devicePubKey,
    keyId: rec.deviceKeyId,
    strictExpiry: true,
  })
  if (!valid) {
    return { ok: false, errorCode: "cert_sig_invalid" }
  }
  const { createdAt: _createdAt, ...baseRec } = rec
  await writeStoredDeviceRecord(
    {
      ...baseRec,
      ownerUserId: expectedOwner,
      ownerRootPubKey: input.ownerRootPubKey,
      cert,
      minRevocationRev: input.minRevocationRev ?? 0,
    },
    expectedOwner,
  )
  await discardPendingDeviceIdentity(rec.deviceKeyId)
  if (typeof navigator !== "undefined" && typeof navigator.storage?.persist === "function") {
    void navigator.storage.persist().catch(() => {})
  }
  return { ok: true, ownerUserId: expectedOwner, deviceKeyId: rec.deviceKeyId }
}

async function ensureLocalDeviceIdentity(
  deviceLabel: string, ownerUserId?: string | null,
): Promise<StoredDeviceAuthRecord> {
  const trimmedLabel = deviceLabel.trim()
  if (!trimmedLabel) throw new Error("Device label is required")
  const cleanOwner = ownerUserId?.trim() || getActiveOwnerUserId() || undefined
  const existing = await readStoredDeviceRecord(cleanOwner)
  const useNative = Boolean(cleanOwner && isMobileNativeOwnerAuthAvailable())
  if (existing && (existing.storageKind === "native" || !useNative || isStoredDeviceCertUnexpired(existing))) {
    if (existing.deviceLabel === trimmedLabel) return existing
    const updated = { ...existing, deviceLabel: trimmedLabel }
    if (updated.storageKind === "native" && cleanOwner) {
      await loadNative(cleanOwner, false, trimmedLabel)
      cachedRecordsByKey.set(recordKey(cleanOwner), updated)
    } else await writeStoredDeviceRecord(updated, cleanOwner)
    return updated
  }
  if (useNative && cleanOwner) {
    const native = await loadNative(cleanOwner, true, trimmedLabel)
    if (native) {
      const rec: StoredDeviceAuthRecord = { ...native, storageKind: "native" }
      cachedRecordsByKey.set(recordKey(cleanOwner), rec)
      rememberActiveOwnerUserId(cleanOwner)
      return rec
    }
  }
  if (!(await isWebCryptoEd25519Supported())) throw new Error("WebCrypto Ed25519 is not supported in this browser")
  const rec = await generateDeviceIdentityRecord(trimmedLabel, cleanOwner)
  await writeStoredDeviceRecord(rec, cleanOwner)
  return rec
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
  meta: Omit<PendingRequest, "resolve" | "reject" | "timer" | "timeoutMs" | "timeoutMessage">,
  resolve: (o: DeviceApprovalOutcome) => void, reject: (e: Error) => void,
): void {
  const timer = setTimeout(() => {
    settlePending(requestId)
    reject(new Error(timeoutMessage))
  }, timeoutMs)
  pendingRequests.set(requestId, {
    ...meta, timeoutMs, timeoutMessage, timer,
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
            privateKey: rec.privateKey, storageKind: rec.storageKind, requestedScopes, sendWs,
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
        const { pakeB, confirmB, KcA } = await createSpake2Submit({
          code: digits,
          requestId,
          ownerUserId: ownerId,
          rootKeyId: req.challenge.rootKeyId,
          pA: pABytes,
          devicePubKey: req.devicePubKey,
          deviceLabel: req.deviceLabel,
        })
        if (pendingRequests.get(requestId) !== req) return
        req.pendingKcA = KcA
        sendWs({
          type: "owner_device:submit", requestId,
          devicePubKey: req.devicePubKey, deviceKeyId: req.deviceKeyId,
          deviceLabel: req.deviceLabel, pakeB, confirmB,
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
  clearTimeout(req.timer)
  req.timer = setTimeout(() => {
    req.reject(new Error(req.timeoutMessage))
  }, req.timeoutMs)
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
    const matched = await verifySpake2ConfirmA(
      req.pendingKcA,
      { requestId: frame.requestId, devicePubKey: req.devicePubKey, rootKeyId: req.challenge.rootKeyId },
      frame.confirmA,
    )
    if (!matched) return req.reject(new Error("OWNER_PAIR_CONFIRM_INVALID"))
  }
  const wrongUser = req.kind !== "pair"
    ? (!req.ownerUserId || frame.cert.ownerUserId !== req.ownerUserId)
    : Boolean(req.ownerUserId && frame.cert.ownerUserId !== req.ownerUserId)
  if (wrongUser) return req.reject(new Error("OWNER_CERT_USER_MISMATCH"))
  if (frame.cert.devicePubKey !== req.devicePubKey || frame.cert.deviceKeyId !== req.deviceKeyId) {
    return req.reject(new Error("OWNER_CERT_DEVICE_MISMATCH"))
  }
  if (!scopesMatch(frame.cert.allowedScopes, req.requestedScopes)) {
    return req.reject(new Error("OWNER_CERT_SCOPE_MISMATCH"))
  }
  if (!(await verifyOwnerDeviceCert(frame.cert, expectedRoot, { strictExpiry: true }))) {
    return req.reject(new Error("OWNER_CERT_SIG_INVALID"))
  }
  if (req.kind === "bot_attest") {
    return req.resolve({
      cert: frame.cert, ownerRootPubKey: expectedRoot, minRevocationRev: frame.minRevocationRev ?? 0,
    })
  }
  const rec = await readStoredDeviceRecord(req.ownerUserId)
  if (!rec || rec.deviceKeyId !== req.deviceKeyId) return req.reject(new Error("Local device identity missing"))
  if (req.kind === "renew" && rec.ownerUserId !== frame.cert.ownerUserId) {
    return req.reject(new Error("OWNER_CERT_USER_MISMATCH"))
  }
  const incomingRev = frame.minRevocationRev ?? 0
  const minRevocationRev = rec.ownerRootPubKey === expectedRoot
    ? Math.max(rec.minRevocationRev, incomingRev)
    : incomingRev
  await writeStoredDeviceRecord(
    { ...rec, ownerUserId: frame.cert.ownerUserId, ownerRootPubKey: expectedRoot, cert: frame.cert, minRevocationRev },
    frame.cert.ownerUserId,
  )
  try {
    const persist = typeof navigator !== "undefined" ? navigator.storage?.persist : undefined
    if (typeof persist === "function") void persist.call(navigator.storage).catch(() => {})
  } catch { /* sandboxed WebView */ }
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
    if (frame.status !== "pending") {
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
  if (rec.cert.expiresAt - nowMs >= RENEW_WINDOW_MS) return { status: "skipped", reason: "not_due" }

  const requestId = `ren_${randomBase64Url(12)}`
  const nonce = randomBase64Url(16)
  const renewPopSig = await signWithRecord(rec, buildOwnerSigningInput(OWNER_AUTH_RENEW_DOMAIN, {
    v: 1, ownerUserId: rec.cert.ownerUserId, deviceKeyId: rec.deviceKeyId, iat: nowMs, nonce,
  }))
  try {
    const outcome = await new Promise<DeviceApprovalOutcome>((resolve, reject) => {
      registerPending(
        requestId, options?.timeoutMs ?? 15_000, "Silent device cert renewal timed out",
        {
          kind: "renew", ownerUserId: targetOwner, deviceLabel: rec.deviceLabel,
          devicePubKey: rec.devicePubKey, deviceKeyId: rec.deviceKeyId,
          privateKey: rec.privateKey, storageKind: rec.storageKind, requestedScopes: rec.cert!.allowedScopes,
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
  const sig = await signWithRecord(rec, buildOwnerSigningInput(domain, {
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

export async function requestSecondaryBotAttestation(opts: {
  ownerUserId: string; expectedRootPubKey: string; machineId: string; botKeyId: string; botPubKey: string
  nowMs: number; timeoutMs: number; send: (frame: Record<string, unknown>) => boolean
}): Promise<{ ok: true; cert: OwnerDeviceCert } | { ok: false; reason: "skip" | "root_mismatch" }> {
  const epoch = getOwnerAccountEpoch()
  const rec = await readStoredDeviceRecord(opts.ownerUserId)
  if (epoch !== getOwnerAccountEpoch()) return { ok: false, reason: "skip" }
  if (!rec?.cert || !rec.ownerRootPubKey || rec.ownerUserId !== opts.ownerUserId
    || rec.cert.ownerUserId !== opts.ownerUserId || rec.cert.expiresAt <= opts.nowMs
    || rec.cert.allowedScopes !== OWNER_ALL_DELEGATABLE_SCOPES) return { ok: false, reason: "skip" }
  if (rec.ownerRootPubKey !== opts.expectedRootPubKey) return { ok: false, reason: "root_mismatch" }
  const deviceLabel = rec.cert.deviceLabel
  const requestId = `batt_${randomBase64Url(12)}`
  const nonce = randomBase64Url(16)
  const attestSig = await signWithRecord(rec, buildOwnerSigningInput(OWNER_AUTH_BOT_ATTEST_DOMAIN, {
    v: 1, ownerUserId: opts.ownerUserId, machineId: opts.machineId, machineBotKeyId: opts.botKeyId,
    machineBotPubKey: opts.botPubKey, deviceLabel, deviceKeyId: rec.deviceKeyId, iat: opts.nowMs, nonce,
  }))
  if (epoch !== getOwnerAccountEpoch()) return { ok: false, reason: "skip" }
  const cert = await new Promise<OwnerDeviceCert>((resolve, reject) => {
    registerPending(requestId, opts.timeoutMs, "Secondary desktop bot attestation timed out", {
      kind: "bot_attest", ownerUserId: opts.ownerUserId, deviceLabel,
      devicePubKey: opts.botPubKey, deviceKeyId: opts.botKeyId,
      requestedScopes: ["bot:message"], pinnedRootPubKey: opts.expectedRootPubKey,
    }, (out) => resolve(out.cert), reject)
    if (!opts.send({
      type: "owner_device:request", requestId, kind: "bot_attest", deviceLabel, devicePubKey: rec.devicePubKey,
      deviceKeyId: rec.deviceKeyId, machineId: opts.machineId, botPubKey: opts.botPubKey,
      currentCert: rec.cert, attestSig, iat: opts.nowMs, nonce,
    })) {
      settlePending(requestId)
      reject(new Error("WebSocket is not connected"))
    }
  })
  return { ok: true, cert }
}

export function resetDeviceAuthForTest(): void {
  ed25519SupportCache = null
  resetMobileNativeStoreForTest()
  for (const req of pendingRequests.values()) clearTimeout(req.timer)
  pendingRequests.clear()
  cachedRecordsByKey.clear()
  if (dbPromise) {
    void dbPromise.then((db) => db.close()).catch(() => {})
    dbPromise = null
  }
  resetOwnerStubForTest()
}
