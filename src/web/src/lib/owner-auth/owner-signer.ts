import { isDesktop, isTauri, tauriInvoke } from "@alook/shared/mode"
import {
  OwnerDeviceWsFrameSchema, computeSha256Hex, normalizeOwnerSignedPayload,
  type OwnerAuthEnvelope, type OwnerAuthScope, type OwnerCertAllowedScopes,
  type OwnerDeviceCert, type OwnerDeviceWsFrame, type OwnerMessageAuthInput,
  type OwnerRevocationList, type OwnerSignedPayload,
} from "@alook/shared/owner-auth"
import type { AlookRequestOptions } from "@alook/sdk/transport"
import { trackAnalyticsEvent } from "@/lib/analytics-foundation"
import { authClient } from "@/lib/auth-session"
import { isOutdatedNativeError } from "@/lib/community/native-error"
import {
  OwnerEgressDeniedError, isOwnerSigningActive, isPlainRecord, normalizeOwnerAuthPath,
  readOwnerSignContext, stripOwnerSignContext,
} from "./sign-context"
import {
  emitOwnerAuthRequired, gateUserWsOutboundFrame, getAccountProtectionEnabled,
  getActiveOwnerUserId, getActiveOwnerWsSender, getDesktopRole, getOwnerAccountEpoch,
  hasAuthorizedDeviceCertHint, registerIncomingOwnerDeviceDispatcher, registerOwnerCacheClearer,
  rememberActiveOwnerUserId, setAccountProtectionEnabled, setDesktopRole, setDeviceCertHint,
} from "./egress-stub"
import {
  getStoredDeviceAuth, handleOwnerDeviceWsFrame, randomBase64Url, signEnvelopeWithDeviceCert,
} from "./device-auth"

type RejectFrame = Extract<OwnerDeviceWsFrame, { type: "owner_device:reject" }>
type RequestFrame = Extract<OwnerDeviceWsFrame, { type: "owner_device:request" }>
type SubmitFrame = Extract<OwnerDeviceWsFrame, { type: "owner_device:submit" }>

export type OwnerPublicKeyInfo = { ownerUserId: string; keyId: string; pubKey: string }
export type OwnerTrustBootstrapResult = {
  status: "bootstrapped" | "already_pinned" | "rebound"; pubKey?: string; keyId?: string
}
export type OwnerTrustRebindResult = {
  status: "rebound" | "bootstrapped" | "already_pinned" | "ready" | "cancelled"
  pubKey?: string; keyId?: string; state?: DesktopOwnerStateSnapshot; daemonSynced?: boolean
}
export type DesktopTrustedDeviceRecord = {
  deviceKeyId: string; devicePubKey: string; deviceLabel: string; allowedScopes: OwnerCertAllowedScopes
  issuedAt: number; approvedAt: number; enrolledAt: number; maxLifetimeExp: number
  expiresAt: number; lastRenewedAt: number; lastActiveAt: number
}
export type DesktopOwnerStateSnapshot = {
  ownerUserId: string; rootKeyId: string; rootPubKey: string; revocationRev: number
  isPrimary?: boolean
  trustedDevices: DesktopTrustedDeviceRecord[]; revocationList: OwnerRevocationList
  signedInventory?: OwnerAuthEnvelope
}
export type DesktopStartPairingResult =
  | {
    status: "started"; requestId: string; code: string; pakeA: string
    ownerRootPubKey: string; rootKeyId: string; desktopLabel?: string
  }
  | { status: "cancelled" }
export type DesktopFinishPairingResult =
  | { status: "approved"; cert: OwnerDeviceCert; minRevocationRev: number; confirmA: string }
  | { status: "wrong_code" | "too_many_attempts"; attemptsLeft: number }
export type DesktopRenewDeviceCertResult = { cert: OwnerDeviceCert; minRevocationRev: number }
export type DesktopRevokeDeviceResult = {
  status: "revoked" | "cancelled"; revocationList?: OwnerRevocationList
  trustedDevices?: DesktopTrustedDeviceRecord[]; revocationRev?: number; daemonSynced?: boolean
}

const CHANNEL_MSG_RE = /^\/api\/community\/channels\/([^/]+)\/messages$/
const FORWARD_MSG_RE = /^\/api\/community\/messages\/forward$/
const BRACKET_CODE_RE = /^\[([a-z0-9_]+)\]/
const IPC_ERROR_CODES = new Set([
  "keychain_locked", "keychain_unavailable", "devices_store_corrupt", "outdated_native",
  "bridge_unavailable", "bridge_rejected", "sign_failed", "renew_failed",
  "crl_refresh_failed", "ipc_failed", "bridge_bootstrap_failed",
])

let outdatedBinary = false
let bootstrapInFlight: Promise<OwnerTrustBootstrapResult | null> | null = null
const protectionProbeInFlight = new Map<string, Promise<boolean>>()
const serverRootKeyIdByOwner = new Map<string, string | null>()
registerOwnerCacheClearer(() => {
  bootstrapInFlight = null
  protectionProbeInFlight.clear()
  serverRootKeyIdByOwner.clear()
})
const listeners = {
  request: new Set<(frame: RequestFrame) => void>(),
  submit: new Set<(frame: SubmitFrame) => void>(),
  reject: new Set<(frame: RejectFrame) => void>(),
}

const asStr = (v: unknown): string | undefined => (typeof v === "string" ? v : undefined)
const normHandle = (raw?: string | null): string | undefined => {
  const t = raw?.trim()
  return t ? (t.startsWith("@") ? t : `@${t}`) : undefined
}
const fanOut = <T>(set: Set<(item: T) => void>, item: T): void => {
  for (const fn of set) {
    try { fn(item) } catch { /* isolate */ }
  }
}
const sub = <T>(set: Set<(item: T) => void>, fn: (item: T) => void): (() => void) => {
  set.add(fn)
  return () => { set.delete(fn) }
}

function classifyDesktopIpcError(error: unknown, cmd: string): string {
  if (isOutdatedNativeError(error)) return "outdated_native"
  const raw = error instanceof Error ? error.message : String(error ?? "")
  const tagged = BRACKET_CODE_RE.exec(raw.trim())?.[1]
  if (tagged && IPC_ERROR_CODES.has(tagged)) return tagged
  if (cmd === "owner_auth_sign") return "sign_failed"
  if (cmd === "owner_auth_sync_local_daemon") return "bridge_bootstrap_failed"
  return "ipc_failed"
}

export function resolveCurrentOwnerHandle(accountId?: string | null): string | undefined {
  try {
    const u = authClient.$store.atoms.session.get().data?.user as
      | { id?: string; name?: string; discriminator?: string } | undefined
    if (u && (!accountId || u.id === accountId) && u.name?.trim() && u.discriminator?.trim()) {
      return `@${u.name.trim().replace(/^@/, "")}#${u.discriminator.trim().replace(/^#/, "")}`
    }
  } catch { /* session atom unavailable in unit tests */ }
  return undefined
}

export const isDesktopOwnerAuthAvailable = (): boolean => isTauri() && isDesktop() && !outdatedBinary

async function invokeOwnerAuth<T>(
  cmd: string, args?: Record<string, unknown>, rethrow = false,
  check?: (v: Record<string, unknown>) => boolean,
): Promise<T | null> {
  if (!isDesktopOwnerAuthAvailable()) return null
  try {
    const raw = args ? await tauriInvoke<T>(cmd, args) : await tauriInvoke<T>(cmd)
    return isPlainRecord(raw) && (!check || check(raw)) ? (raw as T) : null
  } catch (error) {
    const errorCode = classifyDesktopIpcError(error, cmd)
    trackAnalyticsEvent({ kind: "operation", name: "owner_auth.desktop_ipc", outcome: "error", errorCode })
    if (errorCode === "outdated_native") {
      outdatedBinary = true
      return null
    }
    if (rethrow) throw error
    return null
  }
}

const invokePairing = <T>(
  action: string, payload: Record<string, unknown>, rethrow = false,
  check?: (r: Record<string, unknown>) => boolean,
) => invokeOwnerAuth<T>("owner_auth_pairing", { request: { action, ...payload } }, rethrow, check)

export async function getDesktopOwnerState(primaryDeviceLabel?: string): Promise<DesktopOwnerStateSnapshot | null> {
  const state = await invokeOwnerAuth<DesktopOwnerStateSnapshot>(
    "owner_auth_get_state",
    primaryDeviceLabel !== undefined ? { primaryDeviceLabel } : undefined,
    false,
    (r) => typeof r.ownerUserId === "string" && r.ownerUserId.length > 0,
  )
  if (state) rememberActiveOwnerUserId(state.ownerUserId)
  return state
}

export async function getDesktopOwnerPublicKey(): Promise<OwnerPublicKeyInfo | null> {
  const s = await getDesktopOwnerState()
  return s ? { ownerUserId: s.ownerUserId, keyId: s.rootKeyId, pubKey: s.rootPubKey } : null
}

export const startDevicePairingOnDesktop = (input: {
  requestId: string; deviceLabel: string; requestedScopes: OwnerCertAllowedScopes; desktopLabel?: string
}) => invokePairing<DesktopStartPairingResult>(
  "startPairing", input, true, (r) => r.status === "started" || r.status === "cancelled",
)

export const cancelDeviceChallengeOnDesktop = async (requestId: string): Promise<boolean> =>
  (await invokePairing<{ cleared?: boolean }>("cancelChallenge", { requestId }))?.cleared === true

export const finishDevicePairingOnDesktop = (input: {
  requestId: string; devicePubKey: string; deviceLabel: string; pakeB: string; confirmB: string; ttlMs?: number
}) => invokePairing<DesktopFinishPairingResult>(
  "finishPairing", input, true,
  (r) => r.status === "approved" || r.status === "wrong_code" || r.status === "too_many_attempts",
)

export const renewDeviceCertOnDesktop = (input: {
  currentCert: OwnerDeviceCert; renewPopSig: string; iat: number; nonce: string
}) => invokePairing<DesktopRenewDeviceCertResult>("renewDevice", input, false, (r) => isPlainRecord(r.cert))

export const revokeDeviceOnDesktop = (deviceKeyId: string) => invokePairing<DesktopRevokeDeviceResult>(
  "revokeDevice", { deviceKeyId }, true, (r) => r.status === "revoked" || r.status === "cancelled",
)

const syncLocalDaemon = <T>(
  mode: "bootstrap" | "enable" | "rebind" | "commit_primary",
  opts: { ownerHandle?: string; primaryDeviceLabel?: string } | undefined,
  rethrow: boolean,
  okStatuses: readonly string[],
) => {
  const cleanHandle = normHandle(opts?.ownerHandle) ?? resolveCurrentOwnerHandle()
  const primaryDeviceLabel = opts?.primaryDeviceLabel?.trim()
  return invokeOwnerAuth<T>(
    "owner_auth_sync_local_daemon",
    {
      request: {
        mode,
        ...(cleanHandle ? { ownerHandle: cleanHandle } : {}),
        ...(primaryDeviceLabel ? { primaryDeviceLabel } : {}),
      },
    },
    rethrow,
    (r) => typeof r.status === "string" && okStatuses.includes(r.status),
  )
}

export async function bootstrapLocalDaemonOwnerTrust(ownerHandle?: string): Promise<OwnerTrustBootstrapResult | null> {
  if (!isDesktopOwnerAuthAvailable()) return null
  if (bootstrapInFlight) return bootstrapInFlight
  const run = syncLocalDaemon<OwnerTrustBootstrapResult>(
    "bootstrap", { ownerHandle }, false, ["bootstrapped", "already_pinned", "rebound"],
  ).finally(() => { if (bootstrapInFlight === run) bootstrapInFlight = null })
  return (bootstrapInFlight = run)
}

export const prepareEnableProtectionOnDesktop = (primaryDeviceLabel: string) =>
  syncLocalDaemon<OwnerTrustRebindResult>("enable", { primaryDeviceLabel }, true, ["ready", "cancelled"])

export const prepareRebindPrimaryOnDesktop = (primaryDeviceLabel: string) =>
  syncLocalDaemon<OwnerTrustRebindResult>("rebind", { primaryDeviceLabel }, true, ["ready", "cancelled"])

export const commitPrimaryOnDesktop = (ownerHandle?: string) =>
  syncLocalDaemon<OwnerTrustRebindResult>(
    "commit_primary", { ownerHandle }, true, ["rebound", "bootstrapped", "already_pinned"],
  )

export const subscribeOwnerDeviceRequests = (fn: (f: RequestFrame) => void) => sub(listeners.request, fn)
export const subscribeOwnerDeviceSubmits = (fn: (f: SubmitFrame) => void) => sub(listeners.submit, fn)
export const subscribeOwnerDeviceRejects = (fn: (f: RejectFrame) => void) => sub(listeners.reject, fn)

export function handleIncomingOwnerDeviceFrame(msg: unknown): void {
  const parsed = OwnerDeviceWsFrameSchema.safeParse(msg)
  if (!parsed.success) return
  if (parsed.data.type === "owner_device:request") fanOut(listeners.request, parsed.data)
  else if (parsed.data.type === "owner_device:submit") fanOut(listeners.submit, parsed.data)
  else {
    if (parsed.data.type === "owner_device:reject") fanOut(listeners.reject, parsed.data)
    void handleOwnerDeviceWsFrame(parsed.data).catch(() => {})
  }
}
registerIncomingOwnerDeviceDispatcher(handleIncomingOwnerDeviceFrame)

function sendResponderFrame(frame: Record<string, unknown>): boolean {
  const sender = getActiveOwnerWsSender()
  if (!sender) return false
  const gated = gateUserWsOutboundFrame(frame)
  if (!gated.ok) throw new OwnerEgressDeniedError(gated.code, gated.reason)
  const checked = OwnerDeviceWsFrameSchema.safeParse(gated.frame)
  if (!checked.success) throw new OwnerEgressDeniedError("INVALID_DEVICE_PAIRING_FRAME", "Malformed device WS frame")
  sender(checked.data)
  return true
}

export const sendDeviceChallenge = (p: {
  requestId: string; ownerRootPubKey: string; rootKeyId: string; pakeA: string; desktopLabel?: string
}): boolean => sendResponderFrame({ type: "owner_device:challenge", ...p })
export const sendDeviceApprove = (p: {
  requestId: string; ownerRootPubKey: string; cert: OwnerDeviceCert; minRevocationRev?: number; confirmA?: string
}): boolean => sendResponderFrame({ type: "owner_device:approve", ...p })
export const sendDeviceReject = (p: {
  requestId: string; reason?: RejectFrame["reason"]; attemptsLeft?: number
}): boolean => sendResponderFrame({ type: "owner_device:reject", ...p })

export type OwnerProtectionProbe = () => Promise<{ inventory?: { rootKeyId?: string | null } } | null | undefined>

async function probeOwnerInventory(
  ownerId: string,
  probe: OwnerProtectionProbe,
  failClosedOnError: boolean,
): Promise<boolean> {
  const existing = protectionProbeInFlight.get(ownerId)
  if (existing) return existing
  const epoch = getOwnerAccountEpoch()
  const run = probe()
    .then((res) => {
      if (!isPlainRecord(res) || !isPlainRecord(res.inventory)) {
        throw new Error("Empty owner security inventory response")
      }
      const rootKeyId = typeof res.inventory.rootKeyId === "string"
        ? (res.inventory.rootKeyId.trim() || null)
        : null
      const enabled = Boolean(rootKeyId)
      if (epoch === getOwnerAccountEpoch()) {
        serverRootKeyIdByOwner.set(ownerId, rootKeyId)
        setAccountProtectionEnabled(ownerId, enabled)
      }
      return enabled
    })
    .catch((err) => {
      if (err && typeof err === "object" && (err as { name?: unknown }).name === "AbortError") throw err
      if (failClosedOnError) {
        throw new OwnerEgressDeniedError(
          "OWNER_PROTECTION_CHECK_FAILED",
          err instanceof Error ? err.message : "Unable to confirm device protection status.",
        )
      }
      return false
    })
    .finally(() => {
      if (protectionProbeInFlight.get(ownerId) === run) protectionProbeInFlight.delete(ownerId)
    })
  protectionProbeInFlight.set(ownerId, run)
  return run
}

async function resolveAccountProtection(
  ownerId: string,
  probe?: OwnerProtectionProbe,
  failClosedOnError = false,
): Promise<boolean> {
  const cached = getAccountProtectionEnabled(ownerId)
  if (cached !== undefined) return cached
  if (!probe) {
    if (failClosedOnError) {
      throw new OwnerEgressDeniedError(
        "OWNER_PROTECTION_CHECK_FAILED",
        "Unable to confirm device protection status.",
      )
    }
    return false
  }
  return probeOwnerInventory(ownerId, probe, failClosedOnError)
}

async function resolveDesktopSigningRole(
  ownerId: string,
  probe?: OwnerProtectionProbe,
): Promise<"main_computer" | "secondary_desktop"> {
  const cached = getDesktopRole(ownerId)
  if (cached) return cached
  if (!probe) return "main_computer"
  const state = await getDesktopOwnerState()
  if (!state) {
    setDesktopRole(ownerId, "secondary_desktop")
    return "secondary_desktop"
  }
  if (state.isPrimary === true) {
    setDesktopRole(ownerId, "main_computer")
    return "main_computer"
  }
  if (!serverRootKeyIdByOwner.has(ownerId)) {
    await probeOwnerInventory(ownerId, probe, true)
  }
  const serverRootId = serverRootKeyIdByOwner.get(ownerId)
  if (serverRootId && state.rootKeyId === serverRootId) {
    setDesktopRole(ownerId, "main_computer")
    return "main_computer"
  }
  setDesktopRole(ownerId, "secondary_desktop")
  return "secondary_desktop"
}

async function signOwnerPayload(input: {
  kind: "control" | "message"; scope: OwnerAuthScope; payload: OwnerSignedPayload
  machineId?: string; ownerUserId?: string; minRevocationRev?: number; enforce?: boolean; pathname?: string
  probeProtection?: OwnerProtectionProbe
}): Promise<OwnerAuthEnvelope | null> {
  const normalized = normalizeOwnerSignedPayload(input.payload)
  const ownerId = input.ownerUserId?.trim() || getActiveOwnerUserId()
  if (isDesktopOwnerAuthAvailable()) {
    let useDesktopKeychain = true
    if (ownerId) {
      const cached = getAccountProtectionEnabled(ownerId)
      if (cached === false) return null
      if (cached === undefined && input.probeProtection) {
        const enabled = await resolveAccountProtection(ownerId, input.probeProtection, true)
        if (!enabled) return null
      }
      const role = await resolveDesktopSigningRole(ownerId, input.probeProtection)
      if (role === "secondary_desktop") useDesktopKeychain = false
    }
    if (useDesktopKeychain) {
      const request = input.kind === "message"
        ? { kind: "message", payload: normalized }
        : {
            kind: "control", scope: input.scope, payload: normalized,
            ...(input.machineId ? { machineId: input.machineId } : {}),
            ...(input.minRevocationRev !== undefined ? { minRevocationRev: input.minRevocationRev } : {}),
          }
      try {
        const raw = await tauriInvoke<OwnerAuthEnvelope | null>("owner_auth_sign", { request })
        if (raw === null || raw === undefined) {
          throw new OwnerEgressDeniedError("OWNER_SIGN_CANCELLED", "Action cancelled")
        }
        if (!isPlainRecord(raw)) {
          throw new OwnerEgressDeniedError("OWNER_SIGN_FAILED", "Invalid desktop signature response")
        }
        return raw as OwnerAuthEnvelope
      } catch (error) {
        if (error instanceof OwnerEgressDeniedError) throw error
        const errorCode = classifyDesktopIpcError(error, "owner_auth_sign")
        trackAnalyticsEvent({ kind: "operation", name: "owner_auth.desktop_ipc", outcome: "error", errorCode })
        if (errorCode === "outdated_native") {
          outdatedBinary = true
          return null
        }
        throw new OwnerEgressDeniedError("OWNER_SIGN_FAILED", `Desktop signing failed (${errorCode})`)
      }
    }
  }
  if (!ownerId) return null
  const hadHint = hasAuthorizedDeviceCertHint(ownerId)
  const signed = await signEnvelopeWithDeviceCert({
    ownerUserId: ownerId, scope: input.scope, machineId: input.machineId,
    payload: normalized, minRevocationRev: input.minRevocationRev,
  }).catch(() => null)
  if (signed) {
    if (!hadHint) setDeviceCertHint(ownerId, true)
    return signed
  }
  if (hadHint) setDeviceCertHint(ownerId, false)
  const protectedAccount = await resolveAccountProtection(ownerId, input.probeProtection, true)
  if (!protectedAccount) return null
  emitOwnerAuthRequired({ kind: input.kind, scope: input.scope, pathname: input.pathname ?? "" })
  if (input.enforce !== false) {
    throw new OwnerEgressDeniedError("OWNER_AUTH_REQUIRED", `Owner signature required for ${input.scope}`)
  }
  return null
}

async function resolveSenderUserId(options: AlookRequestOptions): Promise<string | null> {
  const direct = asStr(options.authenticationAccount)?.trim()
    || new Headers(options.headers).get("X-Alook-Account-Id")?.trim()
    || getActiveOwnerUserId()
  if (direct) return direct
  return isDesktopOwnerAuthAvailable()
    ? (await getDesktopOwnerPublicKey())?.ownerUserId ?? null
    : (await getStoredDeviceAuth())?.ownerUserId ?? null
}

export async function prepareSignedHttpRequest(
  path: string,
  rawOptions: AlookRequestOptions,
  qualify?: () => void,
  probeProtection?: OwnerProtectionProbe,
): Promise<AlookRequestOptions | undefined> {
  const spec = readOwnerSignContext(rawOptions)
  const options = stripOwnerSignContext(rawOptions)
  const method = (options.method ?? "GET").toUpperCase()
  const pathname = normalizeOwnerAuthPath(path)

  let parsedBody: Record<string, unknown> | null = null
  if (typeof options.body === "string") {
    try {
      const parsed: unknown = JSON.parse(options.body)
      parsedBody = isPlainRecord(parsed) ? parsed : null
    } catch { return options }
  }

  // 1. Message send & forward (canonical conversationRef + dmRecipientHandle).
  if (method === "POST" && parsedBody && (CHANNEL_MSG_RE.test(pathname) || FORWARD_MSG_RE.test(pathname))) {
    const msgSpec = spec?.kind === "message" ? spec : undefined
    const conversationRef = msgSpec?.conversationRef?.trim() || ""
    const senderUserId = await resolveSenderUserId(options)
    if (parsedBody.ownerMessageAuth !== undefined) return options
    const signingActive = isOwnerSigningActive(senderUserId)
    if (!conversationRef) {
      if (signingActive) {
        throw new OwnerEgressDeniedError("OWNER_SIGN_META_UNAVAILABLE", "Missing conversation ref for signed message")
      }
      return options
    }
    const dmRecipientHandle = msgSpec?.dmRecipientHandle?.trim().replace(/^@+/, "").toLowerCase() || undefined
    if (conversationRef.toLowerCase().startsWith("/.dm/") && !dmRecipientHandle) {
      if (signingActive) {
        throw new OwnerEgressDeniedError("OWNER_SIGN_META_UNAVAILABLE", "Missing DM recipient for signed message")
      }
      return options
    }
    if (!senderUserId) return options
    const clientMsgId = asStr(parsedBody.nonce)?.trim() || `msg_${randomBase64Url(16)}`

    if (FORWARD_MSG_RE.test(pathname)) {
      const ids = Array.isArray(parsedBody.messageIds)
        ? [...new Set(parsedBody.messageIds.filter((x): x is string => typeof x === "string" && x.trim().length > 0))]
        : []
      if (ids.length === 0) return options
      qualify?.()
      const envelope = await signOwnerPayload({
        kind: "message", scope: "message:send", ownerUserId: senderUserId, pathname,
        enforce: msgSpec?.enforce, probeProtection,
        payload: {
          type: "message:forward", conversationRef, ...(dmRecipientHandle ? { dmRecipientHandle } : {}),
          senderUserId, clientMsgId, commentHash: await computeSha256Hex((asStr(parsedBody.comment) ?? "").trim()),
          sourceMessageIds: ids,
        },
      })
      qualify?.()
      if (!envelope) return options
      const ownerMessageAuth: OwnerMessageAuthInput = { envelope, clientMsgId }
      return { ...options, body: JSON.stringify({ ...parsedBody, nonce: clientMsgId, ownerMessageAuth }) }
    }

    if (parsedBody.replyToId !== undefined && parsedBody.replyToId !== null && msgSpec?.replyToRef === undefined) {
      if (signingActive) {
        throw new OwnerEgressDeniedError("OWNER_SIGN_META_UNAVAILABLE", "Missing reply target seq for signed message")
      }
      return options
    }
    const attachmentIds = Array.isArray(parsedBody.attachments)
      ? parsedBody.attachments
        .filter((x): x is string => typeof x === "string" && x.trim().length > 0)
        .map((x) => x.trim())
      : []
    qualify?.()
    const envelope = await signOwnerPayload({
      kind: "message", scope: "message:send", ownerUserId: senderUserId, pathname,
      enforce: msgSpec?.enforce, probeProtection,
      payload: {
        type: "message:send", conversationRef, ...(dmRecipientHandle ? { dmRecipientHandle } : {}),
        senderUserId, clientMsgId, textHash: await computeSha256Hex(asStr(parsedBody.content) ?? ""),
        attachmentIds, replyToRef: msgSpec?.replyToRef ?? null,
      },
    })
    qualify?.()
    if (!envelope) return options
    const ownerMessageAuth: OwnerMessageAuthInput = {
      envelope, clientMsgId, ...(attachmentIds.length > 0 ? { attachmentIds } : {}),
    }
    return { ...options, body: JSON.stringify({ ...parsedBody, nonce: clientMsgId, ownerMessageAuth }) }
  }

  // 2. Explicit typed control-plane signing spec attached via withOwnerSign().
  if (!spec || spec.kind === "message") return options
  const ownerUserId = (await resolveSenderUserId(options)) ?? undefined

  if (spec.kind === "multi_bot_bind") {
    if (spec.bots.length === 0 || parsedBody?.ownerAuthByBotId !== undefined) return options
    const ownerAuthByBotId: Record<string, OwnerAuthEnvelope> = {}
    for (const bot of spec.bots) {
      qualify?.()
      const env = await signOwnerPayload({
        kind: "control", scope: "bot:bind", machineId: bot.machineId, ownerUserId,
        enforce: spec.enforce, pathname, probeProtection,
        payload: {
          type: "bot:added", botId: bot.botId, name: bot.name,
          ...(bot.description?.trim() ? { description: bot.description.trim() } : {}),
          ...(bot.seedMemoryMd ? { seedMemoryMd: bot.seedMemoryMd } : {}),
        },
      })
      qualify?.()
      if (!env) return options
      ownerAuthByBotId[bot.botId] = env
    }
    const authPatch = spec.bots.length === 1
      ? { ownerAuth: ownerAuthByBotId[spec.bots[0]!.botId] }
      : { ownerAuthByBotId }
    return { ...options, body: JSON.stringify({ ...(parsedBody ?? {}), ...authPatch }) }
  }

  const primaryField = spec.bodyField ?? "ownerAuth"
  if (parsedBody?.[primaryField] !== undefined) return options
  const targets = [
    { field: primaryField, scope: spec.scope, machineId: spec.machineId, payload: spec.payload, required: true },
    ...(spec.secondaryControl ? [{ ...spec.secondaryControl, required: false }] : []),
  ]
  const nextBody: Record<string, unknown> = { ...(parsedBody ?? {}), ...(spec.patchBody ?? {}) }
  for (const t of targets) {
    if (nextBody[t.field] !== undefined) continue
    qualify?.()
    const env = await signOwnerPayload({
      kind: "control", scope: t.scope as OwnerAuthScope, machineId: t.machineId,
      payload: t.payload as OwnerSignedPayload, ownerUserId, enforce: spec.enforce, pathname, probeProtection,
    })
    qualify?.()
    if (!env) {
      if (t.required) return options
      continue
    }
    nextBody[t.field] = env
  }
  return { ...options, body: JSON.stringify(nextBody) }
}

export function resetOwnerSignerForTest(): void {
  outdatedBinary = false
  bootstrapInFlight = null
  protectionProbeInFlight.clear()
  serverRootKeyIdByOwner.clear()
}
