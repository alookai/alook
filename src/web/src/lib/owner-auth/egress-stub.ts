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
  | "auth" | "connection.ping" | "connection.pong" | "client.activity"
  | "community:focus.set" | "community:typing.start" | "community:typing.stop"
  | "community:bot.runtime_resync" | "agent:interrupt"

export const USER_WS_EGRESS_POLICY = {
  "owner_device:request": "device_pairing_ws", "owner_device:challenge": "device_pairing_ws",
  "owner_device:submit": "device_pairing_ws", "owner_device:approve": "device_pairing_ws",
  "owner_device:reject": "device_pairing_ws", "owner_device:status": "device_pairing_ws",
  auth: "ephemeral_unsigned", "connection.ping": "ephemeral_unsigned", "connection.pong": "ephemeral_unsigned",
  "client.activity": "ephemeral_unsigned", "community:focus.set": "ephemeral_unsigned",
  "community:typing.start": "ephemeral_unsigned", "community:typing.stop": "ephemeral_unsigned",
  "community:bot.runtime_resync": "ephemeral_unsigned", "agent:interrupt": "ephemeral_unsigned",
} as const satisfies Record<UserWsOutboundFrameType, OwnerWsEgressPolicy>

export const OWNER_DEVICE_CERT_HINT_PREFIX = "alook:owner-device-cert-present:"
export type OwnerAuthRequiredEvent = { kind: "control" | "message"; scope: string; pathname: string }
export type WsEgressGateResult =
  | { ok: true; policy: OwnerWsEgressPolicy; frame: Record<string, unknown> }
  | { ok: false; code: "UNCLASSIFIED_WS_FRAME" | "INVALID_DEVICE_PAIRING_FRAME"; reason: string }

let activeOwnerUserId: string | null = null
let activeAccountEpoch = 0
let activeWsSender: ((frame: unknown) => void) | null = null
let incomingDispatcher: ((msg: unknown) => void) | null = null
let incomingSecurityBlockDispatcher: ((msg: unknown) => void) | null = null
const certHintOverrides = new Map<string, boolean>()
const accountProtectionByOwner = new Map<string, boolean>()
const desktopRoleByOwner = new Map<string, "main_computer" | "secondary_desktop">()
const cacheClearers = new Set<() => void>()
const authRequiredListeners = new Set<(event: OwnerAuthRequiredEvent) => void>()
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
  role: "main_computer" | "secondary_desktop",
): void {
  const clean = resolveOwnerKey(ownerUserId, true)
  if (!clean || desktopRoleByOwner.get(clean) === role) return
  desktopRoleByOwner.set(clean, role)
  notifyProtectionListeners()
}

export function getDesktopRole(ownerUserId?: string | null): "main_computer" | "secondary_desktop" | undefined {
  const clean = resolveOwnerKey(ownerUserId)
  return clean ? desktopRoleByOwner.get(clean) : undefined
}

export function setAccountProtectionEnabled(ownerUserId: string | null | undefined, enabled: boolean): void {
  const clean = resolveOwnerKey(ownerUserId, true)
  if (!clean || accountProtectionByOwner.get(clean) === enabled) return
  accountProtectionByOwner.set(clean, enabled)
  notifyProtectionListeners()
}

export function getAccountProtectionEnabled(ownerUserId?: string | null): boolean | undefined {
  const clean = resolveOwnerKey(ownerUserId)
  return clean ? accountProtectionByOwner.get(clean) : undefined
}

export const getActiveOwnerUserId = (): string | undefined => activeOwnerUserId ?? undefined
export const getOwnerAccountEpoch = (): number => activeAccountEpoch
export function rememberActiveOwnerUserId(userId: string | null | undefined): void {
  const next = typeof userId === "string" && userId.trim() ? userId.trim() : null
  if (activeOwnerUserId !== next) {
    activeAccountEpoch += 1
    activeOwnerUserId = next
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
    }
  } catch { /* storage unavailable */ }
  if (prev !== present) notifyProtectionListeners()
}

export function hasAuthorizedDeviceCertHint(ownerUserId?: string | null): boolean {
  const clean = resolveOwnerKey(ownerUserId)
  if (!clean) return false
  if (certHintOverrides.has(clean)) return certHintOverrides.get(clean) === true
  try {
    return typeof localStorage !== "undefined"
      && localStorage.getItem(`${OWNER_DEVICE_CERT_HINT_PREFIX}${clean}`) === "1"
  } catch { return false }
}

export function clearStoredCertHints(): void {
  try {
    if (typeof localStorage !== "undefined") {
      for (let i = localStorage.length - 1; i >= 0; i -= 1) {
        const k = localStorage.key(i)
        if (k?.startsWith(OWNER_DEVICE_CERT_HINT_PREFIX)) localStorage.removeItem(k)
      }
    }
  } catch { /* storage unavailable */ }
}

registerOwnerSigningActiveCheck((ownerUserId) => {
  const cached = getAccountProtectionEnabled(ownerUserId)
  return cached === false ? false : (cached === true || hasAuthorizedDeviceCertHint(ownerUserId))
})
registerSkipLazyOwnerSigningCheck(
  (ownerUserId) => getAccountProtectionEnabled(ownerUserId) === false && !hasAuthorizedDeviceCertHint(ownerUserId),
)

export const registerOwnerCacheClearer = (fn: () => void): void => { cacheClearers.add(fn) }
export function clearDesktopOwnerAuthCaches(): void {
  activeAccountEpoch += 1
  activeOwnerUserId = null
  certHintOverrides.clear()
  accountProtectionByOwner.clear()
  desktopRoleByOwner.clear()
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
  if (incomingSecurityBlockDispatcher) incomingSecurityBlockDispatcher(msg)
  else {
    void import("./security-blocks")
      .then((mod) => mod.dispatchIncomingOwnerSecurityBlockFrame(msg))
      .catch(() => {})
  }
  return true
}

export function resetOwnerStubForTest(): void {
  activeWsSender = null
  clearDesktopOwnerAuthCaches()
  clearStoredCertHints()
}
