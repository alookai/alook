import { BOT_WEBHOOK_PROVIDER_META, type BotWebhookProvider } from "@alook/shared"
import type { AuditEvent } from "@/lib/community/models/audit"
import type { Msg } from "@/lib/community/models/message"

export type PrivateEventKind = "schedule" | "webhook" | "im" | "system"
export type SystemEventIconKind = "thread" | "users" | "user-plus" | "user-minus" | "pencil"

export type PrivateEventItem = {
  id: string
  eventKind: PrivateEventKind
  source: string
  summary: string
  provider?: string
  systemIcon?: SystemEventIconKind
  createdAt: string
  repeatCount?: number
}

function isKnownProvider(key: string): key is BotWebhookProvider {
  return Object.prototype.hasOwnProperty.call(BOT_WEBHOOK_PROVIDER_META, key)
}

function cleanText(value: unknown, maxLen: number): string {
  if (typeof value !== "string") return ""
  return value.replace(/\s+/g, " ").trim().slice(0, maxLen)
}

function formatProviderSource(provider: string | undefined, fallbackName: string | undefined, defaultLabel: string): string {
  const key = provider?.trim().toLowerCase()
  if (key && key !== "custom" && isKnownProvider(key)) {
    return BOT_WEBHOOK_PROVIDER_META[key].label
  }
  return cleanText(fallbackName, 48) || cleanText(provider, 48) || defaultLabel
}

export function privateEventFromAuditEvent(event: AuditEvent): PrivateEventItem | null {
  if (event.kind !== "wake_trigger" || !event.payload || typeof event.payload !== "object") {
    return null
  }
  const payload = event.payload as Record<string, unknown>
  const reason = payload.reason

  if (reason === "schedule") {
    const title = cleanText(payload.title, 180) || "Scheduled task"
    return {
      id: event.id,
      eventKind: "schedule",
      source: "Schedule",
      summary: title,
      createdAt: event.createdAt,
    }
  }

  if (reason === "webhook") {
    const provider = cleanText(payload.provider, 40) || undefined
    const source = formatProviderSource(provider, cleanText(payload.triggerName, 48), "Webhook")
    const summary = cleanText(payload.summary, 180) || cleanText(payload.eventType, 120) || "Webhook triggered"
    return {
      id: event.id,
      eventKind: "webhook",
      source,
      summary,
      ...(provider ? { provider } : {}),
      createdAt: event.createdAt,
    }
  }

  if (reason === "im") {
    const platform = cleanText(payload.platform, 40) || undefined
    const source = formatProviderSource(platform, cleanText(payload.triggerName, 48), "Messaging")
    const sender = cleanText(payload.senderLabel, 60)
    const body = cleanText(payload.summary, 160)
    const summary = sender && body
      ? `${sender}: ${body}`.slice(0, 180)
      : body || sender || cleanText(payload.triggerName, 120) || "Message received"
    return {
      id: event.id,
      eventKind: "im",
      source,
      summary,
      ...(platform ? { provider: platform } : {}),
      createdAt: event.createdAt,
    }
  }

  return null
}

function classifySystemEventIcon(
  content: string,
  systemKind?: Msg["systemKind"],
): SystemEventIconKind {
  if (systemKind === "thread") return "thread"
  if (/^(Renamed|Cleared) the group/i.test(content)) return "pencil"
  if (/^Removed | left the group/i.test(content)) return "user-minus"
  if (/^Created the group/i.test(content)) return "users"
  return "user-plus"
}

export function mutedSystemEventFromMessage(
  m: Pick<Msg, "id" | "content" | "authorName" | "createdAt" | "systemKind">,
): PrivateEventItem {
  const rawContent = cleanText(m.content, 240)
  const rawActor = cleanText(m.authorName, 60)
  const actor = rawActor && rawActor.toLowerCase() !== "unknown" ? rawActor : ""
  const source = actor
  let summary = rawContent
  if (actor && rawContent.toLowerCase().startsWith(`${actor.toLowerCase()} `)) {
    summary = rawContent.slice(actor.length).trim()
  }
  return {
    id: m.id,
    eventKind: "system",
    source,
    summary,
    systemIcon: classifySystemEventIcon(rawContent, m.systemKind),
    createdAt: m.createdAt ?? "",
  }
}
