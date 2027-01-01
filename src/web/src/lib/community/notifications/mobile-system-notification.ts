import {
  createNotificationActivationDrain,
  type NotificationActivationDrainOutcomeEvent,
} from "./notification-activation-drain"
import { NOTIFICATION_UUID_RE } from "./system-notification-route"
import { isMobile, isTauri, isValidLiveStatusDeepLink, tauriInvoke } from "@alook/shared"
import { webInternalTransport } from "@/lib/alook-sdk"
import { createStore } from "@tanstack/store"
import { QueryClient } from "@tanstack/react-query"
import type { TauriWindow } from "@/lib/native-window-lifecycle"

export type MobileSystemNotificationPermission = "granted" | "denied" | "prompt"

type MobilePushCapabilityFlag =
  | "rich_ios"
  | "direct_reply_android"
  | "direct_reply_signed_android"
  | "live_activity_ios"
  | "live_updates_android"

type MobileSystemNotificationCapabilitiesState = {
  capabilities: readonly MobilePushCapabilityFlag[]
  liveStatusCapable: boolean
  promotedNotificationsEnabled: boolean | null
}

export type MobileSystemNotificationRegistration = {
  installationId: string
  platform: "ios" | "android"
  providerEnvironment: "sandbox" | "production"
  providerToken?: string
  previousProviderToken?: string
  appVersion?: string
  capabilities?: MobilePushCapabilityFlag[]
  liveActivityStartToken?: string | null
  liveActivityPushToken?: string | null
  promotedNotificationsEnabled?: boolean
}

type MobileSystemNotificationTargetKind = "dm" | "server"

export type MobileSystemNotificationActivation = {
  notificationId: string
  messageId: string
  targetId: string
  targetKind?: MobileSystemNotificationTargetKind
  serverId?: string
  viewerUserId?: string
  seq?: number
  deepLinkPath?: string
}

const SAFE_ID = /^[A-Za-z0-9_-]{1,128}$/
const UUID = NOTIFICATION_UUID_RE
const LIVE_ACTIVITY_HEX_TOKEN_RE = /^[0-9a-fA-F]{64,512}$/
const DIRECT_REPLY_TOKEN_RE = /^adr_[0-9a-f]{64}$/
const MOBILE_PUSH_CAPABILITIES = new Set<MobilePushCapabilityFlag>([
  "rich_ios",
  "direct_reply_android",
  "direct_reply_signed_android",
  "live_activity_ios",
  "live_updates_android",
])
const REGISTRATION_BASE_KEYS = [
  "installationId",
  "platform",
  "providerEnvironment",
  "providerToken",
  "previousProviderToken",
  "appVersion",
] as const
const REGISTRATION_ALLOWED_KEYS = new Set<string>([
  ...REGISTRATION_BASE_KEYS,
  "capabilities",
  "liveActivityStartToken",
  "liveActivityPushToken",
  "promotedNotificationsEnabled",
])
export type MobilePushPeekErrorReason =
  | "command_not_found"
  | "untrusted_caller"
  | "store_unavailable"
  | "invalid_native_response"
  | "unknown"

const PENDING_UNREGISTRATION_STORAGE_KEY = "alook:mobile-push-pending-unregister:v1"
const MOBILE_PUSH_INSTALLATION_ID_HEADER = "X-Alook-Push-Installation-Id"
const registrationClient = new QueryClient()
const registrationPolicy = createStore({ suppressed: false })
const syncedLiveActivityTokens = new Map<string, string | null>()
let cachedMobileInstallationId: string | null = null
let legacyTakeActivationMode = false

export function resetMobileSystemNotificationLegacyModeForTests(): void {
  legacyTakeActivationMode = false
}

function readNativeErrorDetails(error: unknown): { code: string; message: string } {
  if (typeof error === "string") return { code: "", message: error }
  if (error instanceof Error) {
    const rawCode = (error as Error & { code?: unknown }).code
    return { code: typeof rawCode === "string" ? rawCode : "", message: error.message }
  }
  if (isObject(error)) {
    const code = typeof error.code === "string" ? error.code : ""
    const message = typeof error.message === "string" ? error.message : ""
    return { code, message }
  }
  return { code: "", message: "" }
}

function escapeRegExp(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")
}

const TAURI_COMMAND_MISSING_RE = new RegExp(
  `\\b(?:${[
    "Command\\s+\\S+\\s+not\\s+(?:found|allowed\\s+by\\s+ACL)",
    "Command\\s+not\\s+allowed\\s+on\\s+any\\s+window",
    "\\S+\\s+not\\s+allowed\\s+on\\s+window",
    "not\\s+allowed\\.?\\s+Command\\s+not\\s+found",
  ].join("|")})\\b`,
  "i",
)

function isTauriCommandNotFoundError(error: unknown, command: string): boolean {
  const { message } = readNativeErrorDetails(error)
  if (!message) return false
  const escaped = escapeRegExp(command)
  const pattern = [
    `Command\\s+${escaped}\\s+not\\s+found`,
    `Command\\s+${escaped}\\s+not\\s+allowed\\s+by\\s+ACL`,
    `Command\\s+not\\s+allowed\\s+on\\s+any\\s+window`,
    `${escaped}\\s+not\\s+allowed\\s+on\\s+window`,
    `${escaped}\\s+not\\s+allowed\\.?\\s+Command\\s+not\\s+found`,
  ].join("|")
  return new RegExp(`(?:^|\\b)(?:${pattern})(?:\\b|$)`, "i").test(message)
}

export function classifyMobilePushPeekError(error: unknown): MobilePushPeekErrorReason {
  const { code, message } = readNativeErrorDetails(error)
  const lowerCode = code.toLowerCase()
  if (TAURI_COMMAND_MISSING_RE.test(message)) {
    return "command_not_found"
  }
  if (
    lowerCode === "untrusted_caller"
    || lowerCode === "caller_not_trusted"
    || /\buntrusted_caller\b|Caller is not trusted/i.test(message)
  ) {
    return "untrusted_caller"
  }
  if (
    lowerCode === "store_unavailable"
    || /\bstore_unavailable\b|storage is unavailable/i.test(message)
  ) {
    return "store_unavailable"
  }
  if (
    lowerCode === "invalid_native_response"
    || /\binvalid_native_response\b/i.test(message)
  ) {
    return "invalid_native_response"
  }
  return "unknown"
}

export const mobileSystemNotificationCapabilitiesStore =
  createStore<MobileSystemNotificationCapabilitiesState>({
    capabilities: [],
    liveStatusCapable: false,
    promotedNotificationsEnabled: null,
  })

export function withMobilePushInstallationHeader<T extends { headers?: HeadersInit }>(
  options?: T,
): T | undefined {
  if (!cachedMobileInstallationId || !isTauri() || !isMobile()) return options
  const headers = new Headers(options?.headers)
  if (!headers.has(MOBILE_PUSH_INSTALLATION_ID_HEADER)) {
    headers.set(MOBILE_PUSH_INSTALLATION_ID_HEADER, cachedMobileInstallationId)
  }
  return { ...(options ?? ({} as T)), headers }
}

export type PendingMobilePushUnregistration = {
  installationId?: string
  queuedAt: number
}

function getPendingStorage(): Storage | null {
  try {
    return typeof window !== "undefined" ? window.localStorage : null
  } catch {
    return null
  }
}

export function readPendingMobileSystemNotificationUnregistration(): PendingMobilePushUnregistration | null {
  const storage = getPendingStorage()
  if (!storage) return null
  try {
    const raw = storage.getItem(PENDING_UNREGISTRATION_STORAGE_KEY)
    if (!raw) return null
    const parsed: unknown = JSON.parse(raw)
    if (!isObject(parsed) || typeof parsed.queuedAt !== "number" || !Number.isFinite(parsed.queuedAt)) {
      return null
    }
    const installationId = parsed.installationId
    if (installationId !== undefined) {
      if (typeof installationId !== "string" || !UUID.test(installationId)) return null
      return { installationId: installationId.toLowerCase(), queuedAt: parsed.queuedAt }
    }
    return { queuedAt: parsed.queuedAt }
  } catch {
    return null
  }
}

export function queuePendingMobileSystemNotificationUnregistration(installationId?: string): void {
  if (!isTauri() || !isMobile()) return
  const storage = getPendingStorage()
  if (!storage) return
  const normalizedId = installationId && UUID.test(installationId)
    ? installationId.toLowerCase()
    : readPendingMobileSystemNotificationUnregistration()?.installationId
  const entry: PendingMobilePushUnregistration = {
    ...(normalizedId ? { installationId: normalizedId } : {}),
    queuedAt: Date.now(),
  }
  try {
    storage.setItem(PENDING_UNREGISTRATION_STORAGE_KEY, JSON.stringify(entry))
  } catch {
    // Best-effort persistence when storage is blocked.
  }
}

export function clearPendingMobileSystemNotificationUnregistration(installationId?: string): void {
  const storage = getPendingStorage()
  if (!storage) return
  try {
    if (installationId) {
      const existing = readPendingMobileSystemNotificationUnregistration()
      if (existing?.installationId && existing.installationId !== installationId.toLowerCase()) {
        return
      }
    }
    storage.removeItem(PENDING_UNREGISTRATION_STORAGE_KEY)
  } catch {
    // Ignore storage removal errors.
  }
}

function serializeRegistrationMutation<T>(operation: () => Promise<T>): Promise<T> {
  return registrationClient.getMutationCache().build<T, Error, () => Promise<T>, unknown>(registrationClient, { mutationKey: ["native", "notification-registration"], scope: { id: "native-notification-registration" }, gcTime: 0, mutationFn: (run) => run() }).execute(operation)
}

export function suspendMobileSystemNotificationRegistration() {
  registrationPolicy.setState(() => ({ suppressed: true }))
}

export function resumeMobileSystemNotificationRegistration() {
  registrationPolicy.setState(() => ({ suppressed: false }))
}

function isObject(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value)
}

function hasExactKeys(value: Record<string, unknown>, keys: readonly string[]): boolean {
  const actual = Object.keys(value).sort()
  const expected = [...keys].sort()
  return actual.length === expected.length
    && actual.every((key, index) => key === expected[index])
}

function isSafeId(value: unknown): value is string {
  return typeof value === "string" && SAFE_ID.test(value)
}

function isProviderToken(value: unknown): value is string {
  return typeof value === "string"
    && value.length >= 16
    && value.length <= 4096
    && !/\p{Cc}/u.test(value)
}

function optionalString(
  value: unknown,
  validate: (candidate: unknown) => candidate is string,
): string | undefined | false {
  if (value === null || value === undefined) return undefined
  return validate(value) ? value : false
}

export function parseMobileSystemNotificationPermission(
  value: unknown,
): MobileSystemNotificationPermission | null {
  if (!isObject(value) || !hasExactKeys(value, ["permissionState"])) return null
  return value.permissionState === "granted"
    || value.permissionState === "denied"
    || value.permissionState === "prompt"
    ? value.permissionState
    : null
}

function parseOptionalCapabilities(
  value: unknown,
): MobilePushCapabilityFlag[] | undefined | false {
  if (value === null || value === undefined) return undefined
  if (!Array.isArray(value) || value.length > MOBILE_PUSH_CAPABILITIES.size) return false
  const out: MobilePushCapabilityFlag[] = []
  const seen = new Set<MobilePushCapabilityFlag>()
  for (const item of value) {
    if (typeof item !== "string" || !MOBILE_PUSH_CAPABILITIES.has(item as MobilePushCapabilityFlag)) {
      return false
    }
    const flag = item as MobilePushCapabilityFlag
    if (!seen.has(flag)) {
      seen.add(flag)
      out.push(flag)
    }
  }
  return out
}

function parseOptionalLiveActivityToken(value: unknown): string | null | undefined | false {
  if (value === undefined) return undefined
  if (value === null) return null
  return typeof value === "string" && LIVE_ACTIVITY_HEX_TOKEN_RE.test(value) ? value : false
}

function parseOptionalBoolean(value: unknown): boolean | undefined | false {
  if (value === null || value === undefined) return undefined
  return typeof value === "boolean" ? value : false
}

function isValidMobileDeepLinkPath(value: unknown): value is string {
  return typeof value === "string"
    && !value.includes("//")
    && !/\s/.test(value)
    && isValidLiveStatusDeepLink(value)
}

export function parseMobileSystemNotificationRegistration(
  value: unknown,
): MobileSystemNotificationRegistration | null {
  if (!isObject(value)) return null
  const keys = Object.keys(value)
  if (
    REGISTRATION_BASE_KEYS.some((key) => !(key in value))
    || keys.some((key) => !REGISTRATION_ALLOWED_KEYS.has(key))
  ) {
    return null
  }
  if (typeof value.installationId !== "string" || !UUID.test(value.installationId)) return null
  if (value.platform !== "ios" && value.platform !== "android") return null
  if (value.providerEnvironment !== "sandbox" && value.providerEnvironment !== "production") return null
  if (value.platform === "android" && value.providerEnvironment !== "production") return null

  const providerToken = optionalString(value.providerToken, isProviderToken)
  const previousProviderToken = optionalString(value.previousProviderToken, isProviderToken)
  const appVersion = optionalString(
    value.appVersion,
    (candidate): candidate is string => typeof candidate === "string"
      && candidate.length >= 1
      && candidate.length <= 128,
  )
  const capabilities = parseOptionalCapabilities(value.capabilities)
  const liveActivityStartToken = parseOptionalLiveActivityToken(value.liveActivityStartToken)
  const liveActivityPushToken = parseOptionalLiveActivityToken(value.liveActivityPushToken)
  const promotedNotificationsEnabled = parseOptionalBoolean(value.promotedNotificationsEnabled)
  if (
    providerToken === false
    || previousProviderToken === false
    || appVersion === false
    || capabilities === false
    || liveActivityStartToken === false
    || liveActivityPushToken === false
    || promotedNotificationsEnabled === false
  ) {
    return null
  }
  if (providerToken !== undefined && providerToken === previousProviderToken) return null

  return {
    installationId: value.installationId.toLowerCase(),
    platform: value.platform,
    providerEnvironment: value.providerEnvironment,
    ...(providerToken === undefined ? {} : { providerToken }),
    ...(previousProviderToken === undefined ? {} : { previousProviderToken }),
    ...(appVersion === undefined ? {} : { appVersion }),
    ...(capabilities === undefined ? {} : { capabilities }),
    ...(liveActivityStartToken === undefined ? {} : { liveActivityStartToken }),
    ...(liveActivityPushToken === undefined ? {} : { liveActivityPushToken }),
    ...(promotedNotificationsEnabled === undefined ? {} : { promotedNotificationsEnabled }),
  }
}

function parseOptionalPositiveSeq(value: unknown): number | undefined | false {
  if (value === null || value === undefined) return undefined
  if (typeof value === "number") {
    return Number.isSafeInteger(value) && value > 0 ? value : false
  }
  if (typeof value === "string" && /^[1-9]\d*$/.test(value)) {
    const parsed = Number(value)
    return Number.isSafeInteger(parsed) && parsed > 0 ? parsed : false
  }
  return false
}

export function parseMobileSystemNotificationActivation(
  value: unknown,
): MobileSystemNotificationActivation | null {
  if (!isObject(value)) return null
  const allowedKeys = new Set([
    "notificationId",
    "messageId",
    "targetId",
    "targetKind",
    "serverId",
    "viewerUserId",
    "seq",
    "deepLinkPath",
  ])
  const keys = Object.keys(value)
  if (
    !("notificationId" in value)
    || !("messageId" in value)
    || !("targetId" in value)
    || keys.some((key) => !allowedKeys.has(key))
  ) {
    return null
  }
  if (typeof value.notificationId !== "string" || !UUID.test(value.notificationId)) return null
  if (!isSafeId(value.messageId) || !isSafeId(value.targetId)) return null
  let targetKind: MobileSystemNotificationTargetKind | undefined
  if (value.targetKind !== undefined && value.targetKind !== null) {
    if (value.targetKind !== "dm" && value.targetKind !== "server") return null
    targetKind = value.targetKind
  }
  const serverId = optionalString(value.serverId, isSafeId)
  if (serverId === false) return null
  if (targetKind === "dm" && serverId !== undefined) return null
  const viewerUserId = optionalString(value.viewerUserId, isSafeId)
  if (viewerUserId === false) return null
  const seq = parseOptionalPositiveSeq(value.seq)
  if (seq === false) return null
  const deepLinkPath = optionalString(value.deepLinkPath, isValidMobileDeepLinkPath)
  if (deepLinkPath === false) return null
  return {
    notificationId: value.notificationId.toLowerCase(),
    messageId: value.messageId,
    targetId: value.targetId,
    ...(targetKind === undefined ? {} : { targetKind }),
    ...(serverId === undefined ? {} : { serverId }),
    ...(viewerUserId === undefined ? {} : { viewerUserId }),
    ...(seq === undefined ? {} : { seq }),
    ...(deepLinkPath === undefined ? {} : { deepLinkPath }),
  }
}

async function permissionCommand(
  command: "mobile_system_notification_check_permission" | "mobile_system_notification_request_permission",
): Promise<MobileSystemNotificationPermission> {
  const permission = parseMobileSystemNotificationPermission(await tauriInvoke<unknown>(command))
  if (!permission) throw new Error("invalid_native_response")
  return permission
}

export function checkMobileSystemNotificationPermission(): Promise<MobileSystemNotificationPermission> {
  return permissionCommand("mobile_system_notification_check_permission")
}

export function requestMobileSystemNotificationPermission(): Promise<MobileSystemNotificationPermission> {
  return permissionCommand("mobile_system_notification_request_permission")
}

export async function snapshotMobileSystemNotificationRegistration(): Promise<MobileSystemNotificationRegistration> {
  const snapshot = parseMobileSystemNotificationRegistration(
    await tauriInvoke<unknown>("mobile_system_notification_snapshot"),
  )
  if (!snapshot) throw new Error("invalid_native_response")
  cachedMobileInstallationId = snapshot.installationId
  const capabilities = snapshot.capabilities ?? []
  mobileSystemNotificationCapabilitiesStore.setState(() => ({
    capabilities,
    liveStatusCapable:
      capabilities.includes("rich_ios")
      || capabilities.includes("live_activity_ios")
      || capabilities.includes("live_updates_android"),
    promotedNotificationsEnabled: snapshot.promotedNotificationsEnabled ?? null,
  }))
  return snapshot
}

export async function acknowledgeMobileSystemNotificationRegistration(
  providerToken: string,
): Promise<void> {
  if (!isProviderToken(providerToken)) throw new Error("invalid_provider_token")
  await tauriInvoke("mobile_system_notification_acknowledge_registration", { providerToken })
}

export async function listenMobileSystemNotificationSignals(
  ready: () => void,
): Promise<() => void> {
  const Channel = (window as TauriWindow).__TAURI__?.core?.Channel
  if (!Channel) throw new Error("native_bridge_unavailable")
  const channel = new Channel()
  channel.onmessage = () => ready()
  const registrationId = await tauriInvoke<number>("mobile_system_notification_listen", { channel })
  if (!Number.isSafeInteger(registrationId) || registrationId < 0) {
    throw new Error("invalid_native_response")
  }
  return () => {
    void tauriInvoke("mobile_system_notification_unlisten", { registrationId }).catch(() => undefined)
  }
}

export async function peekMobileSystemNotificationActivation(): Promise<MobileSystemNotificationActivation | null> {
  let value: unknown
  let usedLegacyTakeFallback = false
  if (legacyTakeActivationMode) {
    value = await tauriInvoke<unknown>("mobile_system_notification_take_activation")
  } else {
    try {
      value = await tauriInvoke<unknown>("mobile_system_notification_peek_activation")
    } catch (error) {
      if (!isTauriCommandNotFoundError(error, "mobile_system_notification_peek_activation")) {
        throw error
      }
      value = await tauriInvoke<unknown>("mobile_system_notification_take_activation")
      usedLegacyTakeFallback = true
    }
  }
  if (value === null || value === undefined) {
    if (usedLegacyTakeFallback) legacyTakeActivationMode = true
    return null
  }
  const activation = parseMobileSystemNotificationActivation(value)
  if (!activation) throw new Error("invalid_native_response")
  if (usedLegacyTakeFallback) legacyTakeActivationMode = true
  return activation
}

export async function ackMobileSystemNotificationActivation(notificationId: string): Promise<void> {
  if (!UUID.test(notificationId)) throw new Error("invalid_notification_id")
  if (legacyTakeActivationMode) return
  try {
    await tauriInvoke("mobile_system_notification_ack_activation", { notificationId })
  } catch (error) {
    if (isTauriCommandNotFoundError(error, "mobile_system_notification_ack_activation")) return
    throw error
  }
}

export async function clearMobileSystemNotificationsForViewer(viewerUserId: string): Promise<void> {
  if (!isTauri() || !isMobile()) return
  if (!isSafeId(viewerUserId)) throw new Error("invalid_viewer_user_id")
  await tauriInvoke("mobile_system_notification_clear_viewer", { viewerUserId })
}

export async function dismissMobileSystemNotification(notificationId: string): Promise<void> {
  if (!UUID.test(notificationId)) throw new Error("invalid_notification_id")
  await tauriInvoke("mobile_system_notification_dismiss", { notificationId })
}

export async function dismissMobileSystemNotificationConversation(
  viewerUserId: string,
  targetId: string,
): Promise<void> {
  if (!isSafeId(viewerUserId)) throw new Error("invalid_viewer_user_id")
  if (!isSafeId(targetId)) throw new Error("invalid_target_id")
  await tauriInvoke("mobile_system_notification_dismiss_conversation", { viewerUserId, targetId })
}

async function setMobileDirectReplyToken(token: string): Promise<void> {
  if (!isTauri() || !isMobile()) return
  if (!DIRECT_REPLY_TOKEN_RE.test(token)) return
  await tauriInvoke("mobile_direct_reply_set_token", { token }).catch(() => undefined)
}

export async function clearMobileDirectReplyToken(): Promise<void> {
  if (!isTauri() || !isMobile()) return
  await tauriInvoke("mobile_direct_reply_clear_token").catch(() => undefined)
}

export function resetMobileLiveActivityTokenSyncCache(): void {
  syncedLiveActivityTokens.clear()
}

export async function postMobileSystemNotificationRegistration(
  snapshot: MobileSystemNotificationRegistration,
  fetchImpl?: typeof fetch,
  options: { signal?: AbortSignal; assertActive?: () => void; accountId?: string } = {},
): Promise<void> {
  if (!snapshot.providerToken) throw new Error("provider_token_unavailable")
  await serializeRegistrationMutation(async () => {
    options.assertActive?.()
    if (registrationPolicy.get().suppressed) throw new Error("registration_suspended")
    const response = await webInternalTransport.registerPushDevice(
      {
        installationId: snapshot.installationId,
        platform: snapshot.platform,
        providerEnvironment: snapshot.providerEnvironment,
        providerToken: snapshot.providerToken,
        ...(snapshot.previousProviderToken
          ? { previousProviderToken: snapshot.previousProviderToken }
          : {}),
        ...(snapshot.appVersion ? { appVersion: snapshot.appVersion } : {}),
        ...(snapshot.capabilities ? { capabilities: snapshot.capabilities } : {}),
      },
      fetchImpl,
      {
        signal: options.signal,
        credentials: "same-origin",
        authenticationAccount: options.accountId,
      },
    )
    options.assertActive?.()
    if (!response.ok) throw new Error("registration_failed")
    const body = await response.json().catch(() => null)
    if (
      isObject(body)
      && typeof body.directReplyToken === "string"
      && DIRECT_REPLY_TOKEN_RE.test(body.directReplyToken)
    ) {
      await setMobileDirectReplyToken(body.directReplyToken)
    }
  })
}

export type MobileLiveActivityTokenSyncInput = {
  installationId: string
  kind: "start" | "update"
  token: string | null
}

export async function postMobileLiveActivityToken(
  input: MobileLiveActivityTokenSyncInput,
  fetchImpl?: typeof fetch,
  options: { signal?: AbortSignal; assertActive?: () => void; accountId?: string } = {},
): Promise<void> {
  if (!UUID.test(input.installationId)) throw new Error("invalid_installation_id")
  if (input.kind !== "start" && input.kind !== "update") throw new Error("invalid_live_activity_kind")
  if (input.token !== null && !LIVE_ACTIVITY_HEX_TOKEN_RE.test(input.token)) {
    throw new Error("invalid_live_activity_token")
  }
  const normalizedId = input.installationId.toLowerCase()
  const dedupeKey = `${options.accountId ?? ""}:${normalizedId}:${input.kind}`
  if (syncedLiveActivityTokens.has(dedupeKey) && syncedLiveActivityTokens.get(dedupeKey) === input.token) {
    return
  }
  await serializeRegistrationMutation(async () => {
    options.assertActive?.()
    if (registrationPolicy.get().suppressed) throw new Error("registration_suspended")
    if (
      syncedLiveActivityTokens.has(dedupeKey)
      && syncedLiveActivityTokens.get(dedupeKey) === input.token
    ) {
      return
    }
    const response = await webInternalTransport.registerLiveActivityToken(
      { installationId: normalizedId, kind: input.kind, token: input.token },
      fetchImpl,
      {
        signal: options.signal,
        credentials: "same-origin",
        authenticationAccount: options.accountId,
      },
    )
    options.assertActive?.()
    if (!response.ok) throw new Error("live_activity_token_sync_failed")
    syncedLiveActivityTokens.set(dedupeKey, input.token)
  })
}

export type MobileSystemNotificationUnregistrationProof = {
  providerToken?: string
  previousProviderToken?: string
}

export async function deleteMobileSystemNotificationRegistration(
  installationId: string,
  fetchImpl?: typeof fetch,
  options: {
    signal?: AbortSignal
    assertActive?: () => void
    accountId?: string
    providerToken?: string
    previousProviderToken?: string
  } = {},
): Promise<void> {
  if (!UUID.test(installationId)) throw new Error("invalid_installation_id")
  await serializeRegistrationMutation(async () => {
    options.assertActive?.()
    const validProviderToken = options.providerToken && isProviderToken(options.providerToken)
      ? options.providerToken
      : undefined
    const validPreviousToken = options.previousProviderToken && isProviderToken(options.previousProviderToken)
      ? options.previousProviderToken
      : undefined
    const proof = validProviderToken || validPreviousToken
      ? {
          ...(validProviderToken ? { providerToken: validProviderToken } : {}),
          ...(validPreviousToken ? { previousProviderToken: validPreviousToken } : {}),
        }
      : undefined
    const response = await webInternalTransport.unregisterPushDevice(installationId, proof, fetchImpl, {
      credentials: "same-origin",
      signal: options.signal,
      authenticationAccount: options.accountId,
    })
    options.assertActive?.()
    if (!response.ok) throw new Error("unregistration_failed")
  })
}

export async function unregisterCurrentMobileSystemNotification(
  fetchImpl?: typeof fetch,
  options: { signal?: AbortSignal; assertActive?: () => void; accountId?: string } = {},
): Promise<string | undefined> {
  if (!isTauri() || !isMobile()) return undefined
  options.assertActive?.()
  let snapshot: MobileSystemNotificationRegistration
  try {
    snapshot = await snapshotMobileSystemNotificationRegistration()
  } catch (error) {
    queuePendingMobileSystemNotificationUnregistration()
    throw error
  }
  options.assertActive?.()
  try {
    await deleteMobileSystemNotificationRegistration(snapshot.installationId, fetchImpl, {
      ...options,
      providerToken: snapshot.providerToken,
      previousProviderToken: snapshot.previousProviderToken,
    })
    clearPendingMobileSystemNotificationUnregistration(snapshot.installationId)
    return snapshot.installationId
  } catch (error) {
    queuePendingMobileSystemNotificationUnregistration(snapshot.installationId)
    throw error
  }
}

export type MobileSystemNotificationRegistrationDeps = {
  checkPermission: () => Promise<MobileSystemNotificationPermission>
  requestPermission: () => Promise<MobileSystemNotificationPermission>
  snapshot: () => Promise<MobileSystemNotificationRegistration>
  register: (snapshot: MobileSystemNotificationRegistration) => Promise<void>
  acknowledge: (providerToken: string) => Promise<void>
  syncLiveActivityToken?: (input: MobileLiveActivityTokenSyncInput) => Promise<void>
  unregister: (
    installationId: string,
    proof?: MobileSystemNotificationUnregistrationProof,
  ) => Promise<void>
  readPendingUnregistration?: () => PendingMobilePushUnregistration | null
  clearPendingUnregistration?: (installationId?: string) => void
}

function extractUnregistrationProof(
  snapshot: MobileSystemNotificationRegistration,
): MobileSystemNotificationUnregistrationProof | undefined {
  if (!snapshot.providerToken && !snapshot.previousProviderToken) return undefined
  return {
    ...(snapshot.providerToken ? { providerToken: snapshot.providerToken } : {}),
    ...(snapshot.previousProviderToken ? { previousProviderToken: snapshot.previousProviderToken } : {}),
  }
}

export function createMobileSystemNotificationRegistrationController(
  deps: MobileSystemNotificationRegistrationDeps,
) {
    const protocol = createStore({ disposed: false, active: null as Promise<void> | null, rerun: false, pendingPrompt: false });
    async function runOnce(allowPrompt: boolean) {
        const assert = () => { if (protocol.get().disposed) throw new DOMException("Retired notification registration", "AbortError") }
        assert()
        const pending = deps.readPendingUnregistration?.() ?? null
        let cachedSnapshot: MobileSystemNotificationRegistration | undefined
        if (pending) {
            cachedSnapshot = await deps.snapshot()
            assert()
            const targetInstallationId = pending.installationId ?? cachedSnapshot.installationId
            const proof = targetInstallationId === cachedSnapshot.installationId
                ? extractUnregistrationProof(cachedSnapshot)
                : undefined
            await deps.unregister(targetInstallationId, proof)
            assert()
            deps.clearPendingUnregistration?.(targetInstallationId)
        }
        let permission = await deps.checkPermission();
        assert()
        if (permission === "prompt" && allowPrompt) {
            permission = await deps.requestPermission();
            assert()
        }
        if (permission === "prompt")
            return;
        const snapshot = cachedSnapshot ?? await deps.snapshot();
        assert()
        if (permission === "denied") {
            await deps.unregister(snapshot.installationId, extractUnregistrationProof(snapshot));
            return;
        }
        if (!snapshot.providerToken)
            return;
        const providerToken = snapshot.providerToken;
        await deps.register(snapshot);
        assert()
        await deps.acknowledge(providerToken);
        assert()
        if (
            deps.syncLiveActivityToken
            && snapshot.platform === "ios"
            && snapshot.capabilities?.includes("live_activity_ios")
        ) {
            if (snapshot.liveActivityStartToken !== undefined) {
                await deps.syncLiveActivityToken({
                    installationId: snapshot.installationId,
                    kind: "start",
                    token: snapshot.liveActivityStartToken,
                }).catch(() => undefined);
                assert()
            }
            if (snapshot.liveActivityPushToken !== undefined) {
                await deps.syncLiveActivityToken({
                    installationId: snapshot.installationId,
                    kind: "update",
                    token: snapshot.liveActivityPushToken,
                }).catch(() => undefined);
            }
        }
    }
    function sync(allowPrompt = false): Promise<void> {
        if (protocol.get().disposed)
            return Promise.resolve();
        protocol.setState(state => ({ ...state, pendingPrompt: protocol.get().pendingPrompt || allowPrompt }));
        protocol.setState(state => ({ ...state, rerun: true }));
        const inFlight = protocol.get().active
        if (inFlight) return inFlight
        const active = Promise.resolve().then(async () => {
                while (protocol.get().rerun && !protocol.get().disposed) {
                    protocol.setState(state => ({ ...state, rerun: false }));
                    const promptThisRun = protocol.get().pendingPrompt;
                    protocol.setState(state => ({ ...state, pendingPrompt: false }));
                    try {
                        await runOnce(promptThisRun);
                    }
                    catch {
                        if (protocol.get().rerun) {
                            protocol.setState(state => ({ ...state, pendingPrompt: protocol.get().pendingPrompt || promptThisRun }));
                            continue;
                        }
                    }
                }
            }).finally(() => {
                protocol.setState(state => ({ ...state, active: null }));
            });
        protocol.setState(state => ({ ...state, active }));
        return protocol.get().active!;
    }
    return {
        sync,
        dispose() {
            if (protocol.get().disposed)
                return;
            protocol.setState(state => ({ ...state, disposed: true }));
        },
    };
}

export type MobileSystemNotificationActivationDeps = {
  peek: () => Promise<MobileSystemNotificationActivation | null>
  ack?: (notificationId: string) => Promise<void>
  expectedViewerUserId?: string
  resolveHref?: (activation: MobileSystemNotificationActivation) => string | undefined
  queueDismiss: (notificationId: string, href: string, targetId?: string) => void
  prewarm?: (activation: MobileSystemNotificationActivation, href: string) => void
  navigate: (href: string) => void
  shouldAbortAck?: () => boolean
  onOutcome?: (event: NotificationActivationDrainOutcomeEvent) => void
}

export function createMobileSystemNotificationActivationController(
  deps: MobileSystemNotificationActivationDeps,
) {
  const activation = createNotificationActivationDrain({
    surface: "mobile",
    peek: () => deps.peek(),
    ack: deps.ack,
    expectedViewerUserId: deps.expectedViewerUserId,
    hrefFor: (value) => deps.resolveHref?.(value) ?? mobileSystemNotificationHref(value),
    targetIdFor: (value) => value.targetId,
    queueDismiss: (id, href, targetId) => deps.queueDismiss(id, href, targetId),
    prewarm: deps.prewarm,
    navigate: (href) => deps.navigate(href),
    shouldAbortAck: deps.shouldAbortAck,
    onOutcome: deps.onOutcome,
  })
  return { drain: activation.drain, dispose: activation.dispose }
}

export function mobileSystemNotificationHref(activation: MobileSystemNotificationActivation): string {
  if (activation.deepLinkPath) return activation.deepLinkPath
  return `/c/messages/${encodeURIComponent(activation.messageId)}`
}
