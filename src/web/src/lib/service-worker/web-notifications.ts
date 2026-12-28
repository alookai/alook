import { isBusinessDocumentPath } from "./business-upgrade"

export const WEB_NOTIFICATION_SHOW = "alook:web-notification:show"
export const WEB_NOTIFICATION_DISMISS_CONVERSATION = "alook:web-notification:dismiss-conversation"
export const WEB_NOTIFICATION_CLEAR_VIEWER = "alook:web-notification:clear-viewer"
export const WEB_NOTIFICATION_ACTIVATE = "alook:web-notification:activate"

const WEB_NOTIFICATION_TAG_PREFIX = "alook:conv:"
const WEB_NOTIFICATION_ICON = "/icon-192.png"
const SAFE_ID_RE = /^[A-Za-z0-9_-]{1,128}$/
const NOTIFICATION_ID_RE = /^[A-Za-z0-9_:-]{1,280}$/
const DEFAULT_DEDUPE_MAX_ENTRIES = 256
const DEFAULT_DEDUPE_TTL_MS = 30_000
const DEFAULT_ACTIVATE_TIMEOUT_MS = 1_000

export type WebNotificationDataV1 = {
  version: 1
  notificationId: string
  viewerUserId: string
  targetId: string
  serverId?: string
  messageId: string
  seq?: number
  href: string
  pathname: string
}

export type WebNotificationShowPayload = {
  title: string
  body: string
  data: WebNotificationDataV1
}

export type WebNotificationActivateReply =
  | { accepted: true }
  | { accepted: false; reason: "viewer-mismatch" | "unavailable" }

type WebNotificationRecord = {
  data?: unknown
  tag?: string
  close: () => void
}

type WebNotificationRegistrationLike = {
  showNotification: (title: string, options?: NotificationOptions & { renotify?: boolean }) => Promise<void>
  getNotifications: (filter?: { tag?: string }) => Promise<WebNotificationRecord[]>
}

type WebNotificationWindowClientLike = {
  id?: string
  url: string
  focused?: boolean
  visibilityState?: DocumentVisibilityState
  focus: () => Promise<unknown>
  navigate: (url: string) => Promise<unknown>
  postMessage: (message: unknown, transfer: Transferable[]) => void
}

type WebNotificationWorkerLike = {
  location: { origin: string }
  registration: WebNotificationRegistrationLike
  clients: {
    matchAll: (options: {
      type: "window"
      includeUncontrolled?: boolean
    }) => Promise<readonly WebNotificationWindowClientLike[]>
    openWindow: (url: string) => Promise<unknown>
  }
}

export type WebNotificationDeduper = {
  isDuplicate: (notificationId: string, now?: number) => boolean
}

function isObject(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value)
}

function isSafeId(value: unknown): value is string {
  return typeof value === "string" && SAFE_ID_RE.test(value)
}

export function webNotificationConversationTag(viewerUserId: string, targetId: string): string {
  return `${WEB_NOTIFICATION_TAG_PREFIX}${viewerUserId}:${targetId}`
}

export function webNotificationViewerTagPrefix(viewerUserId: string): string {
  return `${WEB_NOTIFICATION_TAG_PREFIX}${viewerUserId}:`
}

export function deriveWebNotificationId(viewerUserId: string, messageId: string): string {
  return `v1:${viewerUserId}:${messageId}`
}

export function validateCommunityNotificationHref(
  href: unknown,
  origin: string,
): { href: string; pathname: string } | null {
  if (typeof href !== "string" || !href.startsWith("/c") || href.startsWith("//")) return null
  try {
    const parsed = new URL(href, origin)
    if (parsed.origin !== origin || !isBusinessDocumentPath(parsed.pathname)) return null
    return { href: `${parsed.pathname}${parsed.search}`, pathname: parsed.pathname }
  } catch {
    return null
  }
}

export function parseWebNotificationData(
  value: unknown,
  origin: string,
): WebNotificationDataV1 | null {
  if (!isObject(value) || value.version !== 1) return null
  if (typeof value.notificationId !== "string" || !NOTIFICATION_ID_RE.test(value.notificationId)) {
    return null
  }
  if (!isSafeId(value.viewerUserId) || !isSafeId(value.targetId) || !isSafeId(value.messageId)) {
    return null
  }
  if (value.serverId !== undefined && !isSafeId(value.serverId)) return null
  if (
    value.seq !== undefined
    && (typeof value.seq !== "number" || !Number.isSafeInteger(value.seq) || value.seq <= 0)
  ) {
    return null
  }
  const validatedHref = validateCommunityNotificationHref(value.href, origin)
  const validatedPathname = validateCommunityNotificationHref(value.pathname, origin)
  if (!validatedHref || !validatedPathname || validatedHref.pathname !== validatedPathname.pathname) {
    return null
  }
  return {
    version: 1,
    notificationId: value.notificationId,
    viewerUserId: value.viewerUserId,
    targetId: value.targetId,
    ...(value.serverId !== undefined ? { serverId: value.serverId } : {}),
    messageId: value.messageId,
    ...(value.seq !== undefined ? { seq: value.seq } : {}),
    href: validatedHref.href,
    pathname: validatedHref.pathname,
  }
}

export function parseWebNotificationShowPayload(
  value: unknown,
  origin: string,
): WebNotificationShowPayload | null {
  if (!isObject(value)) return null
  if (typeof value.title !== "string" || typeof value.body !== "string") return null
  const title = value.title.trim()
  const body = value.body.trim()
  if (!title || !body) return null
  const data = parseWebNotificationData(value.data, origin)
  if (!data) return null
  return { title, body, data }
}

export function createWebNotificationDeduper(
  maxEntries = DEFAULT_DEDUPE_MAX_ENTRIES,
  ttlMs = DEFAULT_DEDUPE_TTL_MS,
): WebNotificationDeduper {
  const seen = new Map<string, number>()
  return {
    isDuplicate(notificationId: string, now = Date.now()): boolean {
      for (const [id, recordedAt] of seen) {
        if (now - recordedAt >= ttlMs) seen.delete(id)
      }
      const existing = seen.get(notificationId)
      if (existing !== undefined && now - existing < ttlMs) return true
      if (seen.size >= maxEntries) {
        const oldest = seen.keys().next().value
        if (oldest !== undefined) seen.delete(oldest)
      }
      seen.set(notificationId, now)
      return false
    },
  }
}

function normalizedClientPathname(clientUrl: string, origin: string): string | null {
  try {
    const parsed = new URL(clientUrl)
    if (parsed.origin !== origin || !isBusinessDocumentPath(parsed.pathname)) return null
    return parsed.pathname
  } catch {
    return null
  }
}

export async function handleWebNotificationShow(
  sw: WebNotificationWorkerLike,
  rawPayload: unknown,
  deduper: WebNotificationDeduper,
  now = Date.now(),
): Promise<boolean> {
  const payload = parseWebNotificationShowPayload(rawPayload, sw.location.origin)
  if (!payload) return false
  if (deduper.isDuplicate(payload.data.notificationId, now)) return false

  const clients = await sw.clients.matchAll({ type: "window", includeUncontrolled: true })
  const focusedOnTarget = clients.some((client) => {
    if (client.visibilityState !== "visible" || !client.focused) return false
    return normalizedClientPathname(client.url, sw.location.origin) === payload.data.pathname
  })
  if (focusedOnTarget) return false

  await sw.registration.showNotification(payload.title, {
    body: payload.body,
    icon: WEB_NOTIFICATION_ICON,
    tag: webNotificationConversationTag(payload.data.viewerUserId, payload.data.targetId),
    renotify: true,
    data: payload.data,
  })
  return true
}

export async function handleWebNotificationDismissConversation(
  registration: Pick<WebNotificationRegistrationLike, "getNotifications">,
  viewerUserId: unknown,
  targetId: unknown,
): Promise<number> {
  if (!isSafeId(viewerUserId) || !isSafeId(targetId)) return 0
  const notifications = await registration.getNotifications({
    tag: webNotificationConversationTag(viewerUserId, targetId),
  })
  for (const notification of notifications) notification.close()
  return notifications.length
}

export async function handleWebNotificationClearViewer(
  registration: Pick<WebNotificationRegistrationLike, "getNotifications">,
  viewerUserId: unknown,
): Promise<number> {
  if (!isSafeId(viewerUserId)) return 0
  const prefix = webNotificationViewerTagPrefix(viewerUserId)
  const notifications = await registration.getNotifications()
  let closed = 0
  for (const notification of notifications) {
    const dataViewer = isObject(notification.data) ? notification.data.viewerUserId : undefined
    const matchesTag = typeof notification.tag === "string" && notification.tag.startsWith(prefix)
    if (dataViewer === viewerUserId || matchesTag) {
      notification.close()
      closed += 1
    }
  }
  return closed
}

function selectTargetClient(
  clients: readonly WebNotificationWindowClientLike[],
  origin: string,
  targetPathname: string,
): WebNotificationWindowClientLike | null {
  let best: WebNotificationWindowClientLike | null = null
  let bestScore = -1
  for (const client of clients) {
    const pathname = normalizedClientPathname(client.url, origin)
    if (!pathname) continue
    let score = 0
    if (pathname === targetPathname) score += 4
    if (client.focused) score += 2
    if (client.visibilityState === "visible") score += 1
    if (score > bestScore) {
      best = client
      bestScore = score
    }
  }
  return best
}

function activateClientSpa(
  client: WebNotificationWindowClientLike,
  data: WebNotificationDataV1,
  timeoutMs: number,
): Promise<WebNotificationActivateReply | null> {
  if (typeof MessageChannel !== "function") return Promise.resolve(null)
  return new Promise((resolve) => {
    const channel = new MessageChannel()
    let settled = false
    const finish = (reply: WebNotificationActivateReply | null) => {
      if (settled) return
      settled = true
      clearTimeout(timer)
      channel.port1.onmessage = null
      channel.port1.close()
      resolve(reply)
    }
    const timer = setTimeout(() => finish(null), timeoutMs)
    channel.port1.onmessage = (event: MessageEvent<unknown>) => {
      if (isObject(event.data) && event.data.accepted === true) {
        finish({ accepted: true })
        return
      }
      if (
        isObject(event.data)
        && event.data.accepted === false
        && (event.data.reason === "viewer-mismatch" || event.data.reason === "unavailable")
      ) {
        finish({ accepted: false, reason: event.data.reason })
        return
      }
      finish(null)
    }
    try {
      client.postMessage({ type: WEB_NOTIFICATION_ACTIVATE, data }, [channel.port2])
    } catch {
      finish(null)
    }
  })
}

export async function handleWebNotificationClick(
  sw: WebNotificationWorkerLike,
  event: { notification: WebNotificationRecord },
  ackTimeoutMs = DEFAULT_ACTIVATE_TIMEOUT_MS,
): Promise<"activated" | "viewer-mismatch" | "navigated" | "opened" | "ignored"> {
  event.notification.close()
  const data = parseWebNotificationData(event.notification.data, sw.location.origin)
  if (!data) return "ignored"

  const targetUrl = new URL(data.href, sw.location.origin).href
  const clients = await sw.clients.matchAll({ type: "window", includeUncontrolled: true })
  const targetClient = selectTargetClient(clients, sw.location.origin, data.pathname)
  if (!targetClient) {
    await sw.clients.openWindow(targetUrl)
    return "opened"
  }

  await targetClient.focus().catch(() => undefined)
  const reply = await activateClientSpa(targetClient, data, ackTimeoutMs)
  if (reply?.accepted === true) return "activated"
  if (reply?.accepted === false && reply.reason === "viewer-mismatch") return "viewer-mismatch"

  try {
    const navigated = await targetClient.navigate(targetUrl)
    if (navigated) return "navigated"
  } catch {
    // Fall through to openWindow when client.navigate fails.
  }
  await sw.clients.openWindow(targetUrl)
  return "opened"
}
