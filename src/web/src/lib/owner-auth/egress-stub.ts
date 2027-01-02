import { registerAccountStorageResetListener } from "@/lib/account-storage-reset"
import {
  OwnerEgressDeniedError,
  isPlainRecord,
  registerOwnerSigningActiveCheck,
  registerSkipLazyOwnerSigningCheck,
} from "./sign-context"

export {
  CHANNEL_MSG_RE,
  FORWARD_MSG_RE,
  OwnerEgressDeniedError,
  isOwnerSignCancelled,
  isOwnerSigningActive,
  isPlainRecord,
  needsLazyOwnerSigning,
  normalizeOwnerAuthPath,
  readOwnerSignContext,
  stripOwnerSignContext,
  withOwnerSign,
} from "./sign-context"
export type { OwnerSignSpec } from "./sign-context"

export type OwnerWsEgressPolicy = "device_pairing_ws" | "ephemeral_unsigned"
export type UserWsOutboundFrameType =
  | "owner_device:request" | "owner_device:challenge" | "owner_device:submit"
  | "owner_device:approve" | "owner_device:reject" | "owner_device:status"
  | "auth" | "connection.ping" | "connection.pong" | "client.activity" | "client.desktop_role"
  | "community:focus.set" | "community:typing.start" | "community:typing.stop"
  | "community:bot.runtime_resync" | "agent:interrupt"

export const USER_WS_EGRESS_POLICY = {
  "owner_device:request": "device_pairing_ws", "owner_device:challenge": "device_pairing_ws",
  "owner_device:submit": "device_pairing_ws", "owner_device:approve": "device_pairing_ws",
  "owner_device:reject": "device_pairing_ws", "owner_device:status": "device_pairing_ws",
  auth: "ephemeral_unsigned", "connection.ping": "ephemeral_unsigned", "connection.pong": "ephemeral_unsigned",
  "client.activity": "ephemeral_unsigned", "client.desktop_role": "ephemeral_unsigned",
  "community:focus.set": "ephemeral_unsigned",
  "community:typing.start": "ephemeral_unsigned", "community:typing.stop": "ephemeral_unsigned",
  "community:bot.runtime_resync": "ephemeral_unsigned", "agent:interrupt": "ephemeral_unsigned",
} as const satisfies Record<UserWsOutboundFrameType, OwnerWsEgressPolicy>

export const OWNER_DEVICE_CERT_HINT_PREFIX = "alook:owner-device-cert-present:"
export const OWNER_ACCOUNT_PROTECTION_HINT_PREFIX = "alook:owner-account-protection:"
export type OwnerAuthRequiredEvent = { kind: "control" | "message"; scope: string; pathname: string }
export type OwnerSecurityChangedEvent = {
  rootKeyId: string | null
  protectionEnabled: boolean
  updatedAt: number
}
export type WsEgressGateResult =
  | { ok: true; policy: OwnerWsEgressPolicy; frame: Record<string, unknown> }
  | { ok: false; code: "UNCLASSIFIED_WS_FRAME" | "INVALID_DEVICE_PAIRING_FRAME"; reason: string }

let activeOwnerUserId: string | null = null
let activeAccountEpoch = 0
let activeWsSender: ((frame: unknown) => void) | null = null
let incomingDispatcher: ((msg: unknown) => void) | null = null
let incomingSecurityBlockDispatcher: ((msg: unknown) => void) | null = null
let storageWritable = true
const certHintOverrides = new Map<string, boolean>()
const accountProtectionByOwner = new Map<string, boolean>()
const desktopRoleByOwner = new Map<string, "main_computer" | "secondary_desktop">()
const lastSecurityChangedAtByOwner = new Map<string, number>()
const cacheClearers = new Set<() => void>()
const authRequiredListeners = new Set<(event: OwnerAuthRequiredEvent) => void>()
const securityChangedListeners = new Set<(event: OwnerSecurityChangedEvent) => void>()
const protectionListeners = new Set<() => void>()

const resolveOwnerKey = (ownerUserId?: string | null, allowNullFallback = false): string =>
  (ownerUserId === null && !allowNullFallback ? "" : (ownerUserId?.trim() || activeOwnerUserId || ""))

function notifyProtectionListeners(): void {
  for (const fn of protectionListeners) { try { fn() } catch { /* isolate */ } }
}

export function subscribeAccountProtection(listener: () => void): () => void {
  protectionListeners.add(listener)
  return () => { protectionListeners.delete(listener) }
}

export function setDesktopRole(
  ownerUserId: string | null | undefined,
  role: "main_computer" | "secondary_desktop" | null,
): void {
  const clean = resolveOwnerKey(ownerUserId, true)
  if (!clean) return
  const prev = desktopRoleByOwner.get(clean)
  if (role === null) {
    if (prev === undefined) return
    desktopRoleByOwner.delete(clean)
  } else {
    if (prev === role) return
    desktopRoleByOwner.set(clean, role)
  }
  notifyProtectionListeners()
}

export function getDesktopRole(ownerUserId?: string | null): "main_computer" | "secondary_desktop" | undefined {
  const clean = resolveOwnerKey(ownerUserId)
  return clean ? desktopRoleByOwner.get(clean) : undefined
}

export function setAccountProtectionEnabled(ownerUserId: string | null | undefined, enabled: boolean): void {
  const clean = resolveOwnerKey(ownerUserId, true)
  if (!clean) return
  const changed = accountProtectionByOwner.get(clean) !== enabled
  accountProtectionByOwner.set(clean, enabled)
  try {
    if (typeof localStorage !== "undefined") {
      if (enabled) localStorage.setItem(`${OWNER_ACCOUNT_PROTECTION_HINT_PREFIX}${clean}`, "1")
      else localStorage.removeItem(`${OWNER_ACCOUNT_PROTECTION_HINT_PREFIX}${clean}`)
    }
  } catch { /* storage unavailable */ }
  if (changed) notifyProtectionListeners()
}

export function getAccountProtectionEnabled(ownerUserId?: string | null): boolean | undefined {
  const clean = resolveOwnerKey(ownerUserId)
  return clean ? accountProtectionByOwner.get(clean) : undefined
}

export function getPersistedAccountProtectionHint(ownerUserId?: string | null): boolean | undefined {
  const clean = resolveOwnerKey(ownerUserId)
  if (!clean) return undefined
  if (accountProtectionByOwner.has(clean)) return accountProtectionByOwner.get(clean)
  try {
    const raw = typeof localStorage !== "undefined"
      ? localStorage.getItem(`${OWNER_ACCOUNT_PROTECTION_HINT_PREFIX}${clean}`)
      : null
    return raw === "1" ? true : undefined
  } catch { return undefined }
}

export const getActiveOwnerUserId = (): string | undefined => activeOwnerUserId ?? undefined
export const getOwnerAccountEpoch = (): number => activeAccountEpoch
export function rememberActiveOwnerUserId(userId: string | null | undefined): void {
  const next = typeof userId === "string" && userId.trim() ? userId.trim() : null
  if (activeOwnerUserId !== next) {
    activeAccountEpoch += 1
    activeOwnerUserId = next
    lastSecurityChangedAtByOwner.clear()
    notifyProtectionListeners()
  }
}

export function setDeviceCertHint(ownerUserId: string | undefined, present: boolean): void {
  const clean = ownerUserId?.trim()
  if (!clean) return
  const prev = hasAuthorizedDeviceCertHint(clean)
  certHintOverrides.set(clean, present)
  try {
    if (typeof localStorage !== "undefined") {
      if (present) localStorage.setItem(`${OWNER_DEVICE_CERT_HINT_PREFIX}${clean}`, "1")
      else localStorage.removeItem(`${OWNER_DEVICE_CERT_HINT_PREFIX}${clean}`)
      storageWritable = true
    }
  } catch { storageWritable = false }
  if (prev !== present) notifyProtectionListeners()
}

export function hasAuthorizedDeviceCertHint(ownerUserId?: string | null): boolean {
  const clean = resolveOwnerKey(ownerUserId)
  if (!clean) return false
  if (storageWritable) {
    try {
      if (typeof localStorage !== "undefined") {
        return localStorage.getItem(`${OWNER_DEVICE_CERT_HINT_PREFIX}${clean}`) === "1"
      }
    } catch { /* fall back to in-memory override */ }
  }
  return certHintOverrides.get(clean) === true
}

export function syncCrossTabDeviceCertHint(ownerUserId: string | null | undefined): void {
  const clean = resolveOwnerKey(ownerUserId, true)
  if (clean) certHintOverrides.delete(clean)
  else certHintOverrides.clear()
  notifyProtectionListeners()
}

export function clearStoredCertHints(): void {
  try {
    if (typeof localStorage !== "undefined") {
      for (let i = localStorage.length - 1; i >= 0; i -= 1) {
        const k = localStorage.key(i)
        if (
          k?.startsWith(OWNER_DEVICE_CERT_HINT_PREFIX)
          || k?.startsWith(OWNER_ACCOUNT_PROTECTION_HINT_PREFIX)
        ) {
          localStorage.removeItem(k)
        }
      }
    }
  } catch { /* storage unavailable */ }
}

registerOwnerSigningActiveCheck((ownerUserId) => {
  const cached = getAccountProtectionEnabled(ownerUserId)
  return cached === false ? false : (cached === true || hasAuthorizedDeviceCertHint(ownerUserId))
})
registerSkipLazyOwnerSigningCheck((ownerUserId) => (
  getAccountProtectionEnabled(ownerUserId) === false && !hasAuthorizedDeviceCertHint(ownerUserId)
))

export const registerOwnerCacheClearer = (fn: () => void): void => { cacheClearers.add(fn) }
export function clearDesktopOwnerAuthCaches(): void {
  activeAccountEpoch += 1
  activeOwnerUserId = null
  certHintOverrides.clear()
  accountProtectionByOwner.clear()
  desktopRoleByOwner.clear()
  lastSecurityChangedAtByOwner.clear()
  notifyProtectionListeners()
  for (const fn of cacheClearers) { try { fn() } catch { /* isolate */ } }
}
registerAccountStorageResetListener(clearDesktopOwnerAuthCaches)

export function onOwnerAuthRequired(listener: (event: OwnerAuthRequiredEvent) => void): () => void {
  authRequiredListeners.add(listener)
  return () => { authRequiredListeners.delete(listener) }
}
export function emitOwnerAuthRequired(event: OwnerAuthRequiredEvent): void {
  for (const fn of authRequiredListeners) { try { fn(event) } catch { /* isolate */ } }
}

export function gateUserWsOutboundFrame(frame: unknown): WsEgressGateResult {
  if (!isPlainRecord(frame) || typeof frame.type !== "string") {
    return { ok: false, code: "UNCLASSIFIED_WS_FRAME", reason: "WS outbound frame missing string type" }
  }
  if (!Object.prototype.hasOwnProperty.call(USER_WS_EGRESS_POLICY, frame.type)) {
    return { ok: false, code: "UNCLASSIFIED_WS_FRAME", reason: `Unclassified outbound User WS frame: ${frame.type}` }
  }
  const policy = USER_WS_EGRESS_POLICY[frame.type as UserWsOutboundFrameType]
  if (policy === "device_pairing_ws" && (typeof frame.requestId !== "string" || !frame.requestId.trim())) {
    return { ok: false, code: "INVALID_DEVICE_PAIRING_FRAME", reason: "Malformed owner_device WS frame" }
  }
  return { ok: true, policy, frame }
}

export function sendUserWsFrame(rawSend: (frame: object) => void, frame: unknown): void {
  const gated = gateUserWsOutboundFrame(frame)
  if (!gated.ok) throw new OwnerEgressDeniedError(gated.code, gated.reason)
  rawSend(gated.frame)
}
export const wrapUserWsSender = (rawSend: (frame: object) => void): ((frame: unknown) => void) =>
  (frame: unknown) => sendUserWsFrame(rawSend, frame)
export const setActiveOwnerWsSender = (s: ((frame: unknown) => void) | null): void => { activeWsSender = s }
export const getActiveOwnerWsSender = (): ((frame: unknown) => void) | null => activeWsSender
export const registerIncomingOwnerDeviceDispatcher = (fn: (msg: unknown) => void): void => { incomingDispatcher = fn }
export const registerIncomingOwnerSecurityBlockDispatcher = (
  fn: ((msg: unknown) => void) | null,
): void => {
  incomingSecurityBlockDispatcher = fn
}

export function dispatchIncomingOwnerDeviceFrame(msg: unknown): boolean {
  if (!isPlainRecord(msg) || typeof msg.type !== "string" || !msg.type.startsWith("owner_device:")) return false
  if (incomingDispatcher) incomingDispatcher(msg)
  else void import("./owner-signer").then((mod) => mod.handleIncomingOwnerDeviceFrame(msg)).catch(() => {})
  return true
}

export function dispatchIncomingOwnerSecurityBlockFrame(msg: unknown): boolean {
  if (!isPlainRecord(msg) || typeof msg.type !== "string") return false
  if (!msg.type.startsWith("community:owner.security_block")) return false
  incomingSecurityBlockDispatcher?.(msg)
  return true
}

export function onOwnerSecurityChanged(listener: (event: OwnerSecurityChangedEvent) => void): () => void {
  securityChangedListeners.add(listener)
  return () => { securityChangedListeners.delete(listener) }
}

export function isOwnerSecurityChangedFrame(msg: unknown): boolean {
  return isPlainRecord(msg) && msg.type === "community:owner.security_changed"
}

export function dispatchIncomingOwnerSecurityChangedFrame(
  msg: unknown,
  expectedOwnerUserId?: string | null,
): boolean {
  if (!isOwnerSecurityChangedFrame(msg) || !isPlainRecord(msg)) return false
  if (
    typeof msg.protectionEnabled !== "boolean"
    || typeof msg.updatedAt !== "number"
    || !Number.isFinite(msg.updatedAt)
    || (msg.rootKeyId !== null && typeof msg.rootKeyId !== "string")
  ) return true
  const expected = expectedOwnerUserId?.trim() || null
  if (expected && activeOwnerUserId && activeOwnerUserId !== expected) return true
  const targetOwner = expected ?? activeOwnerUserId
  const watermarkKey = targetOwner ?? "__anon__"
  const prevAt = lastSecurityChangedAtByOwner.get(watermarkKey)
  if (prevAt !== undefined && msg.updatedAt < prevAt) return true
  lastSecurityChangedAtByOwner.set(watermarkKey, msg.updatedAt)
  const rootKeyId = typeof msg.rootKeyId === "string" ? (msg.rootKeyId.trim() || null) : null
  const protectionEnabled = msg.protectionEnabled && Boolean(rootKeyId)
  if (targetOwner) setAccountProtectionEnabled(targetOwner, protectionEnabled)
  const event: OwnerSecurityChangedEvent = { rootKeyId, protectionEnabled, updatedAt: msg.updatedAt }
  for (const fn of securityChangedListeners) { try { fn(event) } catch { /* isolate */ } }
  return true
}

const trustedDevicesChangedListeners = new Set<() => void>()

export function onOwnerTrustedDevicesChanged(fn: () => void): () => void {
  trustedDevicesChangedListeners.add(fn)
  return () => { trustedDevicesChangedListeners.delete(fn) }
}

export function emitOwnerTrustedDevicesChanged(): void {
  for (const fn of trustedDevicesChangedListeners) {
    try { fn() } catch { /* isolate */ }
  }
}

export function resetOwnerStubForTest(): void {
  activeWsSender = null
  storageWritable = true
  trustedDevicesChangedListeners.clear()
  clearDesktopOwnerAuthCaches()
  clearStoredCertHints()
}
