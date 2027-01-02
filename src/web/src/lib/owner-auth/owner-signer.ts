import {
  community_machines_owner_protection_check_failed,
} from "#paraglide/messages/community_machines_owner_protection_check_failed"
import { isDesktop, isTauri, tauriInvoke } from "@alook/shared/mode"
import {
  OWNER_PAIR_SESSION_TTL_MS, OwnerDeviceWsFrameSchema, computeSha256Hex, normalizeOwnerSignedPayload,
  type OwnerAuthEnvelope, type OwnerAuthScope, type OwnerCertAllowedScopes,
  type OwnerDeviceCert, type OwnerDeviceWsFrame, type OwnerMessageAuthInput,
  type OwnerRevocationList, type OwnerSignedPayload,
} from "@alook/shared/owner-auth"
import type { AlookRequestOptions } from "@alook/sdk/transport"
import { trackAnalyticsEvent } from "@/lib/analytics-foundation"
import { readSessionOwnerHandle } from "@/lib/community/messages/owner-message-sign-context"
import { isOutdatedNativeError, parseTauriCommandError } from "@/lib/community/native-error"
import { formatTauriCommandErrorCode } from "@/lib/community/native-error-messages"
import {
  CHANNEL_MSG_RE, FORWARD_MSG_RE, OwnerEgressDeniedError, emitOwnerAuthRequired,
  emitOwnerTrustedDevicesChanged, gateUserWsOutboundFrame, getAccountProtectionEnabled,
  getActiveOwnerUserId, getActiveOwnerWsSender, getDesktopRole, getOwnerAccountEpoch,
  getPersistedAccountProtectionHint, hasAuthorizedDeviceCertHint, isOwnerSigningActive,
  isPlainRecord, normalizeOwnerAuthPath, readOwnerSignContext,
  registerIncomingOwnerDeviceDispatcher, registerOwnerCacheClearer, rememberActiveOwnerUserId,
  setAccountProtectionEnabled, setDesktopRole, setDeviceCertHint, stripOwnerSignContext,
} from "./egress-stub"
import {
  getStoredDeviceAuth, handleOwnerDeviceWsFrame, randomBase64Url,
  requestSecondaryBotAttestation, signEnvelopeWithDeviceCert,
} from "./device-auth"

export type RemoteMachineBotApprovalOutcome = {
  machineId: string
  cert: OwnerDeviceCert
  minRevocationRev: number
}
export type RemoteMachineBotApprovalHandle = {
  requestId: string
  machineId: string
  code: string
  command: string
  expiresAt: number
  promise: Promise<RemoteMachineBotApprovalOutcome>
  cancel: () => void
}
export type SecondaryBotSyncOutcome = "ok" | "skipped" | "offline"
type BotAttestRequestFrame = Extract<OwnerDeviceWsFrame, { type: "owner_device:request" }> & {
  kind: "bot_attest"
}

type RejectFrame = Extract<OwnerDeviceWsFrame, { type: "owner_device:reject" }>
type ResponderFrame = Extract<
  OwnerDeviceWsFrame,
  { type: "owner_device:request" | "owner_device:submit" | "owner_device:reject" }
>

type OwnerTrustBootstrapResult = {
  status: "bootstrapped" | "already_pinned" | "rebound"; pubKey?: string; keyId?: string
}
type OwnerTrustRebindResult = {
  status: "rebound" | "bootstrapped" | "already_pinned" | "ready" | "cancelled"
  pubKey?: string; keyId?: string; state?: DesktopOwnerStateSnapshot; daemonSynced?: boolean
}
type DesktopTrustedDeviceRecord = {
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
type DesktopStartPairingResult =
  | {
    status: "started"; requestId: string; code: string; pakeA: string
    ownerRootPubKey: string; rootKeyId: string; desktopLabel?: string; deviceLabel?: string
  }
  | { status: "cancelled" }
type DesktopFinishPairingResult =
  | { status: "approved"; cert: OwnerDeviceCert; minRevocationRev: number; confirmA: string }
  | { status: "wrong_code" | "too_many_attempts"; attemptsLeft: number }
type DesktopRenewDeviceCertResult = { cert: OwnerDeviceCert; minRevocationRev: number }
type DesktopRevokeDeviceResult = {
  status: "revoked" | "cancelled"; revocationList?: OwnerRevocationList
  trustedDevices?: DesktopTrustedDeviceRecord[]; revocationRev?: number; daemonSynced?: boolean
}
export type DesktopStageQrDeviceResult =
  | {
      status: "staged"
      stageId: string
      cert: OwnerDeviceCert
      ownerRootPubKey: string
      rootKeyId: string
      minRevocationRev: number
    }
  | { status: "cancelled" }

const BRACKET_CODE_RE = /^\[([a-z0-9_]+)\]/
const IPC_ERROR_CODES = new Set([
  "keychain_locked", "keychain_unavailable", "devices_store_corrupt", "outdated_native",
  "bridge_unavailable", "bridge_rejected", "sign_failed", "renew_failed", "attest_failed", "device_revoked",
  "crl_refresh_failed", "ipc_failed", "bridge_bootstrap_failed",
  "active_account_required", "account_switched", "untrusted_caller", "data_dir_unavailable", "invalid_request",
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
const responderFrameListeners = new Set<(frame: ResponderFrame) => void>()

const asStr = (v: unknown): string | undefined => (typeof v === "string" ? v : undefined)
const normHandle = (raw?: string | null): string | undefined => {
  const t = raw?.trim()
  return t ? (t.startsWith("@") ? t : `@${t}`) : undefined
}

function handleDesktopIpcError(error: unknown, cmd: string): string {
  let errorCode = cmd === "owner_auth_sign"
    ? "sign_failed"
    : cmd === "owner_auth_sync_local_daemon"
      ? "bridge_bootstrap_failed"
      : "ipc_failed"
  if (isOutdatedNativeError(error)) {
    errorCode = "outdated_native"
  } else {
    const parsed = parseTauriCommandError(error)
    if (parsed.code && IPC_ERROR_CODES.has(parsed.code)) {
      errorCode = parsed.code
    } else {
      const tagged = BRACKET_CODE_RE.exec(parsed.message.trim())?.[1]
      if (tagged && IPC_ERROR_CODES.has(tagged)) errorCode = tagged
    }
  }
  trackAnalyticsEvent({ kind: "operation", name: "owner_auth.desktop_ipc", outcome: "error", errorCode })
  if (errorCode === "outdated_native") outdatedBinary = true
  return errorCode
}

export function resolveCurrentOwnerHandle(accountId?: string | null): string | undefined {
  const h = readSessionOwnerHandle(accountId)
  return h ? `@${h}` : undefined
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
    const errorCode = handleDesktopIpcError(error, cmd)
    if (errorCode === "outdated_native") return null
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
}) => invokePairing<DesktopRenewDeviceCertResult>("renewDevice", input, true, (r) => isPlainRecord(r.cert))

const attestRemoteBotOnDesktop = (input: {
  currentCert: OwnerDeviceCert; attestSig: string; machineId: string
  botPubKey: string; deviceLabel: string; iat: number; nonce: string
}) => invokePairing<DesktopRenewDeviceCertResult>("attestRemoteBot", input, true, (r) => isPlainRecord(r.cert))

export const revokeDeviceOnDesktop = (deviceKeyId: string) => invokePairing<DesktopRevokeDeviceResult>(
  "revokeDevice", { deviceKeyId }, true, (r) => r.status === "revoked" || r.status === "cancelled",
)

export const stageQrDeviceOnDesktop = (input: { devicePubKey: string; deviceLabel: string }) =>
  invokeOwnerAuth<DesktopStageQrDeviceResult>(
    "owner_auth_stage_qr_device",
    input,
    true,
    (r) => r.status === "staged" || r.status === "cancelled",
  )

export const commitQrDeviceOnDesktop = async (stageId: string): Promise<boolean> =>
  (await invokeOwnerAuth<{ committed?: boolean }>("owner_auth_commit_qr_device", { stageId }))?.committed === true

export const discardQrDeviceOnDesktop = async (stageId: string): Promise<boolean> =>
  (await invokeOwnerAuth<{ discarded?: boolean }>("owner_auth_discard_qr_device", { stageId }))?.discarded === true

export { parseDeviceUa } from "./sign-context"

export async function syncDesktopInventoryToCloud(
  primaryLabel: string,
  preloadedState?: DesktopOwnerStateSnapshot | null,
  opts?: {
    replaceRoot?: boolean
    onStateError?: () => void
    isAvailable?: () => boolean
    loadState?: (label?: string) => Promise<DesktopOwnerStateSnapshot | null>
  },
): Promise<number | null> {
  if (!(opts?.isAvailable ?? isDesktopOwnerAuthAvailable)()) return null
  const state = preloadedState?.signedInventory
    ? preloadedState
    : await (opts?.loadState ?? getDesktopOwnerState)(primaryLabel).catch(() => {
      opts?.onStateError?.()
      return null
    })
  if (!state?.signedInventory) return null
  const { webInternalTransport } = await import("@/lib/alook-sdk")
  await webInternalTransport.putOwnerSecurityInventory({
    rootPubKey: state.rootPubKey,
    rootKeyId: state.rootKeyId,
    primaryDeviceLabel: primaryLabel,
    revocationRev: state.revocationRev,
    trustedDevices: state.trustedDevices.map(
      ({ deviceKeyId, deviceLabel, approvedAt, lastActiveAt, expiresAt, allowedScopes }) => ({
        deviceKeyId, deviceLabel, approvedAt, lastActiveAt, expiresAt, allowedScopes,
      }),
    ),
    revocationList: state.revocationList,
    ownerAuth: state.signedInventory,
    ...(opts?.replaceRoot ? { replaceRoot: true } : {}),
  })
  return state.revocationList.issuedAt
}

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

export const prepareDesktopPrimarySetup = (mode: "enable" | "rebind", primaryDeviceLabel: string) =>
  syncLocalDaemon<OwnerTrustRebindResult>(mode, { primaryDeviceLabel }, true, ["ready", "cancelled"])

export const commitPrimaryOnDesktop = (ownerHandle?: string) =>
  syncLocalDaemon<OwnerTrustRebindResult>(
    "commit_primary", { ownerHandle }, true, ["rebound", "bootstrapped", "already_pinned"],
  )

export function subscribeOwnerDeviceFrames(fn: (frame: ResponderFrame) => void): () => void {
  responderFrameListeners.add(fn)
  return () => { responderFrameListeners.delete(fn) }
}

export function handleIncomingOwnerDeviceFrame(msg: unknown): void {
  const parsed = OwnerDeviceWsFrameSchema.safeParse(msg)
  if (!parsed.success) return
  const frame = parsed.data
  if (interceptRemoteBotFrame(frame)) return
  if (
    frame.type === "owner_device:request"
    || frame.type === "owner_device:submit"
    || frame.type === "owner_device:reject"
  ) {
    for (const fn of responderFrameListeners) { try { fn(frame) } catch { /* isolate */ } }
  }
  if (frame.type !== "owner_device:request" && frame.type !== "owner_device:submit") {
    void handleOwnerDeviceWsFrame(frame).catch(() => {})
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
  requestId: string; ownerRootPubKey: string; rootKeyId: string; pakeA: string
  desktopLabel?: string; targetMachineId?: string; deviceLabel?: string
}): boolean => sendResponderFrame({ type: "owner_device:challenge", ...p })
export const sendDeviceApprove = (p: {
  requestId: string; ownerRootPubKey: string; cert: OwnerDeviceCert; minRevocationRev?: number; confirmA?: string
}): boolean => sendResponderFrame({ type: "owner_device:approve", ...p })
export const sendDeviceReject = (p: {
  requestId: string; reason?: RejectFrame["reason"]; attemptsLeft?: number
}): boolean => sendResponderFrame({ type: "owner_device:reject", ...p })

const BOT_CERT_RENEW_WINDOW_MS = 7 * 86_400_000
const SECONDARY_ATTEST_TIMEOUT_MS = 15_000
const REMOTE_MACHINE_ID_RE = /^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/
type RemoteBotSession = {
  epoch: number
  machineId: string
  deviceLabel: string
  ownerRootPubKey: string
  finishing: boolean
  onWrongCode?: (attemptsLeft: number) => void
  timer: ReturnType<typeof setTimeout>
  resolve: (out: RemoteMachineBotApprovalOutcome) => void
  reject: (err: Error) => void
}
const activeRemoteBotApprovals = new Map<string, RemoteBotSession>()
const attestInFlightByOwner = new Map<string, Promise<SecondaryBotSyncOutcome>>()
const trackBotOp = (name: string, outcome: "ok" | "error", errorCode?: string) =>
  trackAnalyticsEvent({ kind: "operation", name, outcome, ...(errorCode ? { errorCode } : {}) })
const syncLocalBot = <T>(request: Record<string, unknown>, rethrow = false) =>
  invokeOwnerAuth<T>("owner_auth_sync_local_daemon", { request }, rethrow)

function clearRemoteBotSessions(): void {
  for (const s of activeRemoteBotApprovals.values()) {
    clearTimeout(s.timer)
    s.reject(new Error("Account session changed"))
  }
  activeRemoteBotApprovals.clear()
  attestInFlightByOwner.clear()
}
registerOwnerCacheClearer(clearRemoteBotSessions)

function failRemoteBot(
  id: string, err: Error, rejectReason?: "invalid" | "expired" | "cancelled" | "too_many_attempts",
  errorCode?: string, attemptsLeft?: number, cancelChallenge = true,
): void {
  const s = activeRemoteBotApprovals.get(id)
  if (!s) return
  clearTimeout(s.timer)
  activeRemoteBotApprovals.delete(id)
  if (cancelChallenge) void cancelDeviceChallengeOnDesktop(id).catch(() => {})
  if (rejectReason) {
    try {
      sendDeviceReject({
        requestId: id, reason: rejectReason, ...(attemptsLeft !== undefined ? { attemptsLeft } : {}),
      })
    } catch {}
  }
  if (errorCode) trackBotOp("owner_auth.remote_bot_approve", "error", errorCode)
  s.reject(err)
}

export async function handleRemoteBotAttestFrame(frame: BotAttestRequestFrame): Promise<boolean> {
  if (!isDesktopOwnerAuthAvailable()) return false
  const epoch = getOwnerAccountEpoch()
  const state = await getDesktopOwnerState().catch(() => null)
  if (epoch !== getOwnerAccountEpoch()) return false
  if (!state?.isPrimary || (frame.currentCert && state.rootKeyId !== frame.currentCert.issuerKeyId)) return false
  try {
    if (!frame.currentCert || !frame.attestSig || !frame.machineId || !frame.botPubKey
      || frame.iat === undefined || !frame.nonce) throw new Error("malformed")
    const res = await attestRemoteBotOnDesktop({
      currentCert: frame.currentCert, attestSig: frame.attestSig, machineId: frame.machineId,
      botPubKey: frame.botPubKey, deviceLabel: frame.deviceLabel, iat: frame.iat, nonce: frame.nonce,
    })
    if (epoch !== getOwnerAccountEpoch()) return false
    if (!res) throw new Error("attest_failed")
    sendDeviceApprove({
      requestId: frame.requestId, ownerRootPubKey: state.rootPubKey,
      cert: res.cert, minRevocationRev: res.minRevocationRev,
    })
    emitOwnerTrustedDevicesChanged()
    trackBotOp("owner_auth.remote_bot_attest_respond", "ok")
  } catch (err) {
    if (epoch !== getOwnerAccountEpoch()) return false
    const p = parseTauriCommandError(err)
    const rev = p.code === "device_revoked" || p.message.includes("[device_revoked]")
    sendDeviceReject({ requestId: frame.requestId, reason: rev ? "revoked" : "invalid" })
    trackBotOp("owner_auth.remote_bot_attest_respond", "error", rev ? "revoked" : "invalid")
  }
  return true
}

function interceptRemoteBotFrame(frame: OwnerDeviceWsFrame): boolean {
  if (frame.type === "owner_device:request" && frame.kind === "bot_attest") {
    void handleRemoteBotAttestFrame({ ...frame, kind: "bot_attest" }).catch(() => {})
    return true
  }
  const id = frame.requestId
  const remote = activeRemoteBotApprovals.get(id)
  if (!remote) return false
  if (frame.type === "owner_device:submit") {
    if (remote.finishing) return true
    remote.finishing = true
    void finishDevicePairingOnDesktop({
      requestId: id, devicePubKey: frame.devicePubKey,
      deviceLabel: remote.deviceLabel, pakeB: frame.pakeB, confirmB: frame.confirmB,
    }).then((res) => {
      if (activeRemoteBotApprovals.get(id) !== remote || remote.epoch !== getOwnerAccountEpoch()) return
      if (!res) throw new Error("Failed finishing remote bot pairing")
      if (res.status === "wrong_code") {
        remote.finishing = false
        sendDeviceReject({ requestId: id, reason: "wrong_code", attemptsLeft: res.attemptsLeft })
        return remote.onWrongCode?.(res.attemptsLeft)
      }
      if (res.status === "too_many_attempts") {
        return failRemoteBot(
          id, new Error("Too many incorrect pairing codes"), "too_many_attempts", "too_many_attempts", 0, false,
        )
      }
      if (res.status !== "approved") return
      clearTimeout(remote.timer)
      activeRemoteBotApprovals.delete(id)
      sendDeviceApprove({
        requestId: id, ownerRootPubKey: remote.ownerRootPubKey,
        cert: res.cert, minRevocationRev: res.minRevocationRev, confirmA: res.confirmA,
      })
      emitOwnerTrustedDevicesChanged()
      trackBotOp("owner_auth.remote_bot_approve", "ok")
      remote.resolve({ machineId: remote.machineId, cert: res.cert, minRevocationRev: res.minRevocationRev })
    }).catch((err) => {
      if (activeRemoteBotApprovals.get(id) !== remote || remote.epoch !== getOwnerAccountEpoch()) return
      failRemoteBot(
        id, err instanceof Error ? err : new Error("Remote bot approval failed"), "invalid", "finish_error",
      )
    })
    return true
  }
  if (frame.type === "owner_device:reject" || (frame.type === "owner_device:status" && frame.status !== "pending")) {
    const isRej = frame.type === "owner_device:reject"
    failRemoteBot(
      id, new Error(`Remote bot approval ${isRej ? `rejected (${frame.reason ?? "denied"})` : frame.status}`),
      undefined, isRej ? undefined : frame.status,
    )
    return true
  }
  return false
}

export async function startRemoteMachineBotApproval(input: {
  machineId: string
  machineLabel: string
  timeoutMs?: number
  onWrongCode?: (attemptsLeft: number) => void
}): Promise<RemoteMachineBotApprovalHandle | null> {
  if (!isDesktopOwnerAuthAvailable()) return null
  const machineId = input.machineId.trim()
  if (!REMOTE_MACHINE_ID_RE.test(machineId)) throw new Error("Invalid machineId")
  const rawLabel = (input.machineLabel.trim() || `Machine ${machineId}`).slice(0, 120)
  const requestId = `rbot_${randomBase64Url(12)}`
  const epoch = getOwnerAccountEpoch()
  const started = await startDevicePairingOnDesktop({
    requestId, deviceLabel: rawLabel, requestedScopes: ["bot:message"],
  })
  if (!started || started.status === "cancelled") return null
  if (epoch !== getOwnerAccountEpoch()) {
    void cancelDeviceChallengeOnDesktop(requestId).catch(() => {})
    return null
  }
  const deviceLabel = started.deviceLabel ?? rawLabel
  const ttlMs = input.timeoutMs ?? OWNER_PAIR_SESSION_TTL_MS
  let timer: ReturnType<typeof setTimeout> | undefined
  const promise = new Promise<RemoteMachineBotApprovalOutcome>((resolve, reject) => {
    timer = setTimeout(
      () => failRemoteBot(requestId, new Error("Remote bot approval timed out"), "expired"), ttlMs,
    )
    activeRemoteBotApprovals.set(requestId, {
      epoch, machineId, deviceLabel, ownerRootPubKey: started.ownerRootPubKey,
      finishing: false, onWrongCode: input.onWrongCode, resolve, reject, timer,
    })
  })
  const cleanupUnsent = () => {
    if (timer) clearTimeout(timer)
    activeRemoteBotApprovals.delete(requestId)
    void cancelDeviceChallengeOnDesktop(requestId).catch(() => {})
  }
  let sent = false
  try {
    sent = sendDeviceChallenge({
      requestId, ownerRootPubKey: started.ownerRootPubKey, rootKeyId: started.rootKeyId,
      pakeA: started.pakeA, targetMachineId: machineId, deviceLabel,
    })
  } catch (err) {
    cleanupUnsent()
    throw err
  }
  if (!sent) {
    cleanupUnsent()
    throw new Error("WebSocket is not connected")
  }
  return {
    requestId, machineId, code: started.code, expiresAt: Date.now() + ttlMs, promise,
    command: `npx --yes @alook/daemon@latest daemon pair-bots --code ${started.code} --id ${machineId}`,
    cancel: () => failRemoteBot(requestId, new Error("Remote bot approval cancelled"), "cancelled"),
  }
}

export async function syncSecondaryDesktopBotCertIfNeeded(
  ownerUserId?: string, options?: { nowMs?: number; timeoutMs?: number },
): Promise<SecondaryBotSyncOutcome> {
  const ownerId = ownerUserId?.trim() || getActiveOwnerUserId()
  if (!isDesktopOwnerAuthAvailable() || !ownerId || getDesktopRole(ownerId) !== "secondary_desktop") return "skipped"
  const existing = attestInFlightByOwner.get(ownerId)
  if (existing) return existing
  const epoch = getOwnerAccountEpoch()
  const run = (async (): Promise<SecondaryBotSyncOutcome> => {
    const nowMs = options?.nowMs ?? Date.now()
    const info = await syncLocalBot<{
      status: string; pubKey?: string; machineId?: string; botPubKey?: string
      botKeyId?: string; botCertExpiresAt?: number
    }>({ mode: "read_bot_key" }).catch(() => null)
    if (epoch !== getOwnerAccountEpoch()) return "skipped"
    if (!info || info.status !== "ready" || !info.machineId || !info.botPubKey || !info.botKeyId || !info.pubKey
      || (info.botCertExpiresAt && info.botCertExpiresAt - nowMs >= BOT_CERT_RENEW_WINDOW_MS)) return "skipped"
    try {
      const res = await requestSecondaryBotAttestation({
        ownerUserId: ownerId, expectedRootPubKey: info.pubKey, machineId: info.machineId,
        botKeyId: info.botKeyId, botPubKey: info.botPubKey, nowMs,
        timeoutMs: options?.timeoutMs ?? SECONDARY_ATTEST_TIMEOUT_MS, send: sendResponderFrame,
      })
      if (epoch !== getOwnerAccountEpoch()) return "skipped"
      if (!res.ok) {
        if (res.reason === "root_mismatch") trackBotOp("owner_auth.secondary_bot_attest", "error", "root_mismatch")
        return "skipped"
      }
      const ok = (await syncLocalBot<{ status: string }>({ mode: "install_bot_cert", cert: res.cert }, true))?.status
        === "installed"
      if (epoch !== getOwnerAccountEpoch()) return "skipped"
      trackBotOp("owner_auth.secondary_bot_attest", ok ? "ok" : "error", ok ? undefined : "install_failed")
      return ok ? "ok" : "skipped"
    } catch (err) {
      if (epoch !== getOwnerAccountEpoch()) return "skipped"
      const msg = err instanceof Error ? err.message : String(err ?? "")
      const offline = msg.includes("not connected") || msg.includes("desktop_offline") || msg.includes("timed out")
      trackBotOp("owner_auth.secondary_bot_attest", "error", offline ? "offline" : "failed")
      return offline ? "offline" : "skipped"
    }
  })().finally(() => { if (attestInFlightByOwner.get(ownerId) === run) attestInFlightByOwner.delete(ownerId) })
  attestInFlightByOwner.set(ownerId, run)
  return run
}

type OwnerProtectionProbe = () => Promise<{ inventory?: { rootKeyId?: string | null } } | null | undefined>

async function probeOwnerInventory(ownerId: string, probe: OwnerProtectionProbe): Promise<boolean> {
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
      throw new OwnerEgressDeniedError(
        "OWNER_PROTECTION_CHECK_FAILED",
        community_machines_owner_protection_check_failed(),
        { userFacing: true },
      )
    })
    .finally(() => {
      if (protectionProbeInFlight.get(ownerId) === run) protectionProbeInFlight.delete(ownerId)
    })
  protectionProbeInFlight.set(ownerId, run)
  return run
}

async function resolveAccountProtection(ownerId: string, probe?: OwnerProtectionProbe): Promise<boolean> {
  const cached = getAccountProtectionEnabled(ownerId)
  if (cached !== undefined) return cached
  if (getPersistedAccountProtectionHint(ownerId) === true) {
    if (probe) void probeOwnerInventory(ownerId, probe).catch(() => {})
    return true
  }
  if (!probe) {
    throw new OwnerEgressDeniedError(
      "OWNER_PROTECTION_CHECK_FAILED",
      community_machines_owner_protection_check_failed(),
      { userFacing: true },
    )
  }
  return probeOwnerInventory(ownerId, probe)
}

async function resolveDesktopSigningRole(
  ownerId: string,
  probe?: OwnerProtectionProbe,
): Promise<"main_computer" | "secondary_desktop"> {
  const cached = getDesktopRole(ownerId)
  if (cached) return cached
  if (!probe) return "main_computer"
  const state = await getDesktopOwnerState()
  if (!state || state.ownerUserId !== ownerId) {
    setDesktopRole(ownerId, "secondary_desktop")
    return "secondary_desktop"
  }
  if (state.isPrimary === true) {
    setDesktopRole(ownerId, "main_computer")
    return "main_computer"
  }
  if (!serverRootKeyIdByOwner.has(ownerId)) {
    await probeOwnerInventory(ownerId, probe)
  }
  const serverRootId = serverRootKeyIdByOwner.get(ownerId)
  const role = serverRootId && state.rootKeyId === serverRootId ? "main_computer" : "secondary_desktop"
  setDesktopRole(ownerId, role)
  return role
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
      if (
        cached === undefined
        && getDesktopRole(ownerId) !== "secondary_desktop"
      ) {
        const localState = await getDesktopOwnerState()
        if (localState && localState.ownerUserId === ownerId && localState.isPrimary === true) {
          setAccountProtectionEnabled(ownerId, true)
          setDesktopRole(ownerId, "main_computer")
          if (input.probeProtection) void probeOwnerInventory(ownerId, input.probeProtection).catch(() => {})
        }
      }
      const latestProtection = getAccountProtectionEnabled(ownerId)
      if (
        latestProtection === undefined
        && input.probeProtection
        && !(await resolveAccountProtection(ownerId, input.probeProtection))
      ) {
        return null
      }
      if (getAccountProtectionEnabled(ownerId) === false) return null
      if ((await resolveDesktopSigningRole(ownerId, input.probeProtection)) === "secondary_desktop") {
        useDesktopKeychain = false
      }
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
        const errorCode = handleDesktopIpcError(error, "owner_auth_sign")
        if (errorCode === "outdated_native") return null
        const localized = formatTauriCommandErrorCode(errorCode)
        throw new OwnerEgressDeniedError(
          "OWNER_SIGN_FAILED",
          localized ?? `Desktop signing failed (${errorCode})`,
          localized ? { userFacing: true } : undefined,
        )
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
  if (!(await resolveAccountProtection(ownerId, input.probeProtection))) return null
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
    ? (await getDesktopOwnerState())?.ownerUserId ?? null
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
    const requireSignedMeta = async (): Promise<boolean> => {
      if (isOwnerSigningActive(senderUserId)) return true
      if (!senderUserId || !probeProtection) return false
      const enabled = await resolveAccountProtection(senderUserId, probeProtection)
      qualify?.()
      return enabled
    }
    if (!conversationRef) {
      if (await requireSignedMeta()) {
        throw new OwnerEgressDeniedError("OWNER_SIGN_META_UNAVAILABLE", "Missing conversation ref for signed message")
      }
      return options
    }
    const dmRecipientHandle = msgSpec?.dmRecipientHandle?.trim().replace(/^@+/, "").toLowerCase() || undefined
    if (conversationRef.toLowerCase().startsWith("/.dm/") && !dmRecipientHandle) {
      if (await requireSignedMeta()) {
        throw new OwnerEgressDeniedError("OWNER_SIGN_META_UNAVAILABLE", "Missing DM recipient for signed message")
      }
      return options
    }
    if (!senderUserId) return options
    const clientMsgId = asStr(parsedBody.nonce)?.trim() || `msg_${randomBase64Url(16)}`
    let payload: OwnerSignedPayload
    let attachmentIds: string[] = []
    let stripForumInlineReply = false
    if (FORWARD_MSG_RE.test(pathname)) {
      const ids = Array.isArray(parsedBody.messageIds)
        ? [...new Set(parsedBody.messageIds.filter((x): x is string => typeof x === "string" && x.trim().length > 0))]
        : []
      if (ids.length === 0) return options
      payload = {
        type: "message:forward", conversationRef, ...(dmRecipientHandle ? { dmRecipientHandle } : {}),
        senderUserId, clientMsgId, commentHash: await computeSha256Hex((asStr(parsedBody.comment) ?? "").trim()),
        sourceMessageIds: ids,
      }
    } else {
      if (parsedBody.replyToId !== undefined && parsedBody.replyToId !== null && msgSpec?.replyToRef === undefined) {
        if (await requireSignedMeta()) {
          throw new OwnerEgressDeniedError("OWNER_SIGN_META_UNAVAILABLE", "Missing reply target seq for signed message")
        }
        return options
      }
      // Forum inline initialReply is handled server-side without a separate signature and owns the attachments;
      // when signing activates (incl. cold-boot probe), omit both so the caller falls through to signed step 2.
      stripForumInlineReply = isPlainRecord(parsedBody.initialReply)
      attachmentIds = !stripForumInlineReply && Array.isArray(parsedBody.attachments)
        ? parsedBody.attachments
          .filter((x): x is string => typeof x === "string" && x.trim().length > 0)
          .map((x) => x.trim())
        : []
      const pageId = isPlainRecord(parsedBody.page) && typeof parsedBody.page.id === "string"
        ? parsedBody.page.id.trim() || undefined
        : undefined
      payload = {
        type: "message:send", conversationRef, ...(dmRecipientHandle ? { dmRecipientHandle } : {}),
        senderUserId, clientMsgId, textHash: await computeSha256Hex(asStr(parsedBody.content) ?? ""),
        attachmentIds, replyToRef: msgSpec?.replyToRef ?? null,
        ...(pageId ? { pageId } : {}),
      }
    }
    qualify?.()
    const envelope = await signOwnerPayload({
      kind: "message", scope: "message:send", ownerUserId: senderUserId, pathname,
      enforce: msgSpec?.enforce, probeProtection, payload,
    })
    qualify?.()
    if (!envelope) return options
    const ownerMessageAuth: OwnerMessageAuthInput = {
      envelope, clientMsgId, ...(attachmentIds.length > 0 ? { attachmentIds } : {}),
    }
    const wireBody: Record<string, unknown> = { ...parsedBody, nonce: clientMsgId, ownerMessageAuth }
    if (stripForumInlineReply) {
      delete wireBody.initialReply
      delete wireBody.attachments
    }
    return { ...options, body: JSON.stringify(wireBody) }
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
  clearRemoteBotSessions()
}
