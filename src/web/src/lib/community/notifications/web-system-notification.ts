import { isTauri } from "@alook/shared/mode"
import { registerAccountStorageResetListener } from "@/lib/account-storage-reset"
import {
  reportClientError,
  type NotifPipelineOutcome,
  type NotifPipelineStage,
} from "@/lib/client-errors"
import {
  WEB_NOTIFICATION_ACTIVATE,
  WEB_NOTIFICATION_CLEAR_VIEWER,
  WEB_NOTIFICATION_DISMISS_CONVERSATION,
  WEB_NOTIFICATION_SHOW,
  deriveWebNotificationId,
  handleWebNotificationClearViewer,
  handleWebNotificationDismissConversation,
  parseWebNotificationData,
  type WebNotificationActivateReply,
  type WebNotificationDataV1,
  type WebNotificationShowPayload,
} from "@/lib/service-worker/web-notifications"
import type { SystemNotificationCandidate } from "./system-notification-candidate"
import { systemNotificationHref, systemNotificationPathname } from "./system-notification-route"

const WEB_NOTIFICATIONS_ENABLED_PREFIX = "alook:web-notifications:enabled:v1:"

export type WebNotificationSupportStatus =
  | "supported"
  | "native"
  | "ios_install_required"
  | "unsupported"

export type WebNotificationSettingsSnapshot = {
  readonly support: WebNotificationSupportStatus
  readonly permission: NotificationPermission | "unsupported"
  readonly enabled: boolean
}

const SERVER_SNAPSHOT: WebNotificationSettingsSnapshot = Object.freeze({
  support: "unsupported",
  permission: "unsupported",
  enabled: false,
})

const SAFE_ID_RE = /^[A-Za-z0-9_-]{1,128}$/
const settingsListeners = new Set<() => void>()
const snapshotCache = new Map<string, WebNotificationSettingsSnapshot>()

export function reportNotificationPipeline(
  stage: NotifPipelineStage,
  outcome: NotifPipelineOutcome,
  durationMs?: number,
): void {
  const safeDuration =
    typeof durationMs === "number" && Number.isFinite(durationMs)
      ? Math.max(0, Math.min(86_400_000, Math.round(durationMs)))
      : undefined
  reportClientError(`Notification ${stage}: ${outcome}`, {
    kind: "notification_pipeline",
    boundary: "notification_pipeline",
    code: `${stage}_${outcome}`,
    noStack: true,
    breadcrumbs: [],
    state: {
      notifStage: stage,
      notifOutcome: outcome,
      ...(safeDuration !== undefined ? { durationMs: safeDuration } : {}),
    },
  })
}

function isValidViewerId(viewerUserId: string | null | undefined): viewerUserId is string {
  return typeof viewerUserId === "string" && SAFE_ID_RE.test(viewerUserId)
}

function isIosWebDevice(): boolean {
  if (typeof navigator === "undefined") return false
  const ua = navigator.userAgent ?? ""
  const platform = navigator.platform ?? ""
  if (/(iphone|ipad|ipod)/i.test(ua)) return true
  return /(macintosh|macintel)/i.test(`${ua} ${platform}`) && Number(navigator.maxTouchPoints ?? 0) > 1
}

function isStandaloneDisplayMode(): boolean {
  if (typeof window === "undefined") return false
  const nav = navigator as Navigator & { standalone?: boolean }
  if (nav.standalone === true) return true
  try {
    return window.matchMedia?.("(display-mode: standalone)").matches === true
  } catch {
    return false
  }
}

export function getWebNotificationSupportStatus(): WebNotificationSupportStatus {
  if (typeof window === "undefined") return "unsupported"
  if (isTauri()) return "native"
  if (isIosWebDevice() && !isStandaloneDisplayMode()) return "ios_install_required"
  if (!window.isSecureContext || !("Notification" in window) || !("serviceWorker" in navigator)) {
    return "unsupported"
  }
  return "supported"
}

export function getWebNotificationPermission(): NotificationPermission | "unsupported" {
  if (typeof window === "undefined" || !("Notification" in window)) return "unsupported"
  try {
    return window.Notification.permission
  } catch {
    return "unsupported"
  }
}

function readWebNotificationPreference(viewerUserId: string | null | undefined): boolean {
  if (!isValidViewerId(viewerUserId) || typeof window === "undefined") return false
  try {
    return window.localStorage.getItem(`${WEB_NOTIFICATIONS_ENABLED_PREFIX}${viewerUserId}`) === "1"
  } catch {
    return false
  }
}

function writeWebNotificationPreference(viewerUserId: string, enabled: boolean): void {
  if (!isValidViewerId(viewerUserId) || typeof window === "undefined") return
  try {
    if (enabled) {
      window.localStorage.setItem(`${WEB_NOTIFICATIONS_ENABLED_PREFIX}${viewerUserId}`, "1")
    } else {
      window.localStorage.removeItem(`${WEB_NOTIFICATIONS_ENABLED_PREFIX}${viewerUserId}`)
    }
  } catch {
    // Ignore storage failures in restricted browsing modes.
  }
}

function notifySettingsChanged(): void {
  for (const listener of [...settingsListeners]) {
    listener()
  }
}

export function getServerWebNotificationSettingsSnapshot(): WebNotificationSettingsSnapshot {
  return SERVER_SNAPSHOT
}

export function getWebNotificationSettingsSnapshot(
  viewerUserId: string | null | undefined,
): WebNotificationSettingsSnapshot {
  const support = getWebNotificationSupportStatus()
  const permission = support === "supported" ? getWebNotificationPermission() : "unsupported"
  const enabled =
    support === "supported"
    && permission === "granted"
    && readWebNotificationPreference(viewerUserId)
  const cacheKey = viewerUserId ?? ""
  const previous = snapshotCache.get(cacheKey)
  if (
    previous
    && previous.support === support
    && previous.permission === permission
    && previous.enabled === enabled
  ) {
    return previous
  }
  const next = Object.freeze({ support, permission, enabled })
  snapshotCache.set(cacheKey, next)
  return next
}

export function isWebNotificationsEnabled(viewerUserId: string | null | undefined): boolean {
  return getWebNotificationSettingsSnapshot(viewerUserId).enabled
}

export function subscribeWebNotificationSettings(
  viewerUserId: string | null | undefined,
  listener: () => void,
): () => void {
  settingsListeners.add(listener)
  const unregisterReset = registerAccountStorageResetListener(listener)
  if (typeof window === "undefined") {
    return () => {
      settingsListeners.delete(listener)
      unregisterReset()
    }
  }
  const targetKey = isValidViewerId(viewerUserId)
    ? `${WEB_NOTIFICATIONS_ENABLED_PREFIX}${viewerUserId}`
    : null
  const onStorage = (event: StorageEvent) => {
    if (event.key === null || (targetKey !== null && event.key === targetKey)) {
      listener()
    }
  }
  const onVisibility = () => {
    if (document.visibilityState === "visible") listener()
  }
  window.addEventListener("storage", onStorage)
  window.addEventListener("focus", listener)
  document.addEventListener("visibilitychange", onVisibility)
  return () => {
    settingsListeners.delete(listener)
    unregisterReset()
    window.removeEventListener("storage", onStorage)
    window.removeEventListener("focus", listener)
    document.removeEventListener("visibilitychange", onVisibility)
  }
}

export async function enableWebNotifications(
  viewerUserId: string,
): Promise<NotificationPermission | "unsupported"> {
  if (!isValidViewerId(viewerUserId) || getWebNotificationSupportStatus() !== "supported") {
    return "unsupported"
  }
  const started = performance.now()
  let permission = getWebNotificationPermission()
  if (permission === "default") {
    permission = await window.Notification.requestPermission()
  }
  writeWebNotificationPreference(viewerUserId, permission === "granted")
  notifySettingsChanged()
  reportNotificationPipeline(
    "permission",
    permission === "granted" ? "ok" : permission === "denied" ? "denied" : "suppressed",
    performance.now() - started,
  )
  return permission
}

export async function disableWebNotifications(viewerUserId: string): Promise<void> {
  if (!isValidViewerId(viewerUserId)) return
  writeWebNotificationPreference(viewerUserId, false)
  notifySettingsChanged()
  await clearWebSystemNotificationsForViewer(viewerUserId).catch(() => undefined)
}

async function getActiveServiceWorkerRegistration(): Promise<ServiceWorkerRegistration | null> {
  if (typeof window === "undefined" || isTauri() || !("serviceWorker" in navigator)) {
    return null
  }
  try {
    const registration = await navigator.serviceWorker.getRegistration("/")
    if (registration) return registration
    return (await navigator.serviceWorker.getRegistration()) ?? null
  } catch {
    return null
  }
}

export async function showWebSystemNotification(
  candidate: SystemNotificationCandidate,
): Promise<void> {
  if (!isWebNotificationsEnabled(candidate.viewerUserId)) return
  if (typeof window === "undefined") return
  const started = performance.now()
  const presentation = (window as Window & {
    alookNativeNotificationPresentationV1?: (identity: unknown) => boolean
  }).alookNativeNotificationPresentationV1
  const focusedHere =
    document.visibilityState === "visible"
    && (typeof document.hasFocus !== "function" || document.hasFocus())
  if (
    focusedHere
    && presentation?.({
      viewerUserId: candidate.viewerUserId,
      targetId: candidate.target.channelId,
    }) === true
  ) {
    reportNotificationPipeline("present", "suppressed", performance.now() - started)
    return
  }

  const registration = await getActiveServiceWorkerRegistration()
  const activeWorker = registration?.active ?? navigator.serviceWorker.controller
  if (!activeWorker || typeof activeWorker.postMessage !== "function") {
    reportNotificationPipeline("present", "error", performance.now() - started)
    return
  }

  const payload: WebNotificationShowPayload = {
    title: candidate.title,
    body: candidate.body,
    data: {
      version: 1,
      notificationId: deriveWebNotificationId(candidate.viewerUserId, candidate.target.messageId),
      viewerUserId: candidate.viewerUserId,
      targetId: candidate.target.channelId,
      ...(candidate.target.kind === "server" ? { serverId: candidate.target.serverId } : {}),
      messageId: candidate.target.messageId,
      seq: candidate.target.seq,
      href: systemNotificationHref(candidate.target),
      pathname: systemNotificationPathname(candidate.target),
    },
  }
  activeWorker.postMessage({ type: WEB_NOTIFICATION_SHOW, payload })
  reportNotificationPipeline("present", "ok", performance.now() - started)
}

export async function dismissWebSystemNotificationConversation(
  viewerUserId: string,
  targetId: string,
): Promise<void> {
  if (!isValidViewerId(viewerUserId) || !isValidViewerId(targetId) || isTauri()) return
  const registration = await getActiveServiceWorkerRegistration()
  const activeWorker = registration?.active ?? (
    typeof navigator !== "undefined" && "serviceWorker" in navigator
      ? navigator.serviceWorker.controller
      : null
  )
  if (activeWorker && typeof activeWorker.postMessage === "function") {
    activeWorker.postMessage({
      type: WEB_NOTIFICATION_DISMISS_CONVERSATION,
      viewerUserId,
      targetId,
    })
    return
  }
  if (registration && typeof registration.getNotifications === "function") {
    await handleWebNotificationDismissConversation(registration, viewerUserId, targetId)
  }
}

export async function clearWebSystemNotificationsForViewer(viewerUserId: string): Promise<void> {
  if (!isValidViewerId(viewerUserId) || isTauri()) return
  const registration = await getActiveServiceWorkerRegistration()
  const activeWorker = registration?.active ?? (
    typeof navigator !== "undefined" && "serviceWorker" in navigator
      ? navigator.serviceWorker.controller
      : null
  )
  if (activeWorker && typeof activeWorker.postMessage === "function") {
    activeWorker.postMessage({
      type: WEB_NOTIFICATION_CLEAR_VIEWER,
      viewerUserId,
    })
    return
  }
  if (registration && typeof registration.getNotifications === "function") {
    await handleWebNotificationClearViewer(registration, viewerUserId)
  }
}

export function listenWebSystemNotificationActivations(
  onActivate: (
    data: WebNotificationDataV1,
    reply: (result: WebNotificationActivateReply) => void,
  ) => void,
): () => void {
  if (typeof window === "undefined" || isTauri() || !("serviceWorker" in navigator)) {
    return () => undefined
  }
  const container = navigator.serviceWorker
  if (typeof container.addEventListener !== "function") return () => undefined
  const onMessage = (event: MessageEvent<unknown>) => {
    const raw = event.data as { type?: unknown; data?: unknown } | null
    if (!raw || typeof raw !== "object" || raw.type !== WEB_NOTIFICATION_ACTIVATE) return
    const port = event.ports?.[0]
    const reply = (result: WebNotificationActivateReply) => {
      try {
        port?.postMessage(result)
      } catch {
        // Ignore closed MessagePort errors.
      }
    }
    const parsed = parseWebNotificationData(raw.data, window.location.origin)
    if (!parsed) {
      reply({ accepted: false, reason: "unavailable" })
      return
    }
    onActivate(parsed, reply)
  }
  container.addEventListener("message", onMessage)
  return () => {
    container.removeEventListener("message", onMessage)
  }
}
