export type DesktopSystemNotificationTarget =
  | {
    kind: "server"
    serverId: string
    channelId: string
    messageId: string
    seq: number
  }
  | {
    kind: "dm"
    channelId: string
    messageId: string
    seq: number
  }

export type DesktopSystemNotificationActivation = {
  notificationId: string
  viewerUserId: string
  target: DesktopSystemNotificationTarget
}

export type SystemNotificationPathnameTarget =
  | { kind: "server"; serverId: string; channelId: string }
  | { kind: "dm"; channelId: string }

export type SystemNotificationRouteTarget =
  | { kind: "server"; serverId: string; channelId: string; seq: number | null }
  | { kind: "dm"; channelId: string; seq: number | null }

const SAFE_ID = /^[A-Za-z0-9_-]{1,128}$/
export const NOTIFICATION_UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i

function exactKeys(value: Record<string, unknown>, keys: readonly string[]) {
  const actual = Object.keys(value).sort()
  const expected = [...keys].sort()
  return actual.length === expected.length && actual.every((key, index) => key === expected[index])
}

function isObject(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value)
}

function safeId(value: unknown): value is string {
  return typeof value === "string" && SAFE_ID.test(value)
}

function safeSeq(value: unknown): value is number {
  return typeof value === "number" && Number.isSafeInteger(value) && value > 0
}

export function parseDesktopSystemNotificationActivation(
  value: unknown,
): DesktopSystemNotificationActivation | null {
  if (!isObject(value) || !exactKeys(value, ["notificationId", "viewerUserId", "target"])) return null
  if (typeof value.notificationId !== "string" || !NOTIFICATION_UUID_RE.test(value.notificationId)) return null
  if (!safeId(value.viewerUserId)) return null
  if (!isObject(value.target) || typeof value.target.kind !== "string") return null

  const target = value.target
  if (target.kind === "server") {
    if (!exactKeys(target, ["kind", "serverId", "channelId", "messageId", "seq"])) return null
    if (!safeId(target.serverId) || !safeId(target.channelId) || !safeId(target.messageId) || !safeSeq(target.seq)) return null
    return {
      notificationId: value.notificationId.toLowerCase(),
      viewerUserId: value.viewerUserId,
      target: {
        kind: "server",
        serverId: target.serverId,
        channelId: target.channelId,
        messageId: target.messageId,
        seq: target.seq,
      },
    }
  }

  if (target.kind === "dm") {
    if (!exactKeys(target, ["kind", "channelId", "messageId", "seq"])) return null
    if (!safeId(target.channelId) || !safeId(target.messageId) || !safeSeq(target.seq)) return null
    return {
      notificationId: value.notificationId.toLowerCase(),
      viewerUserId: value.viewerUserId,
      target: {
        kind: "dm",
        channelId: target.channelId,
        messageId: target.messageId,
        seq: target.seq,
      },
    }
  }

  return null
}

export function systemNotificationPathname(target: SystemNotificationPathnameTarget): string {
  if (target.kind === "dm") {
    return `/c/me/${encodeURIComponent(target.channelId)}`
  }
  return `/c/channels/${encodeURIComponent(target.serverId)}/${encodeURIComponent(target.channelId)}`
}

export function systemNotificationHref(target: SystemNotificationRouteTarget): string {
  const pathname = systemNotificationPathname(target)
  if (target.seq !== null && Number.isSafeInteger(target.seq) && target.seq > 0) {
    return `${pathname}?seq=${target.seq}`
  }
  return pathname
}
