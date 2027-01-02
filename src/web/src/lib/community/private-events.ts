import * as msg from "#paraglide/messages"
import { isBotWebhookProvider, type BotWebhookProvider } from "@alook/shared/bot-webhook-providers"
import { parseNameAndTag } from "@alook/shared/lib/discriminator"
import type { BotMemoryUpdateEmbed } from "@alook/shared"
import { getWebhookProviderLabel } from "@/lib/community/bots/webhook-provider-label"
import type { AuditEvent } from "@/lib/community/models/audit"
import type { Msg } from "@/lib/community/models/message"

export type PrivateEventKind = "schedule" | "webhook" | "im" | "system"
export type SystemEventIconKind =
  | "alook-dm"
  | "thread"
  | "users"
  | "user-plus"
  | "user-minus"
  | "pencil"
  | "message"
  | "check"
  | "memory"

type PrivateEventDmPeer = {
  direction: "from" | "to"
  name: string
  discriminator: string
  fullHandle: string
}

export type PrivateEventItem = {
  id: string
  eventKind: PrivateEventKind
  actorId?: string
  actorAvatar?: string
  actorAvatarSeed?: string
  source: string
  summary: string
  summaryTitle?: string
  provider?: string
  systemIcon?: SystemEventIconKind
  dmPeer?: PrivateEventDmPeer
  memoryUpdate?: BotMemoryUpdateEmbed
  createdAt: string
  repeatCount?: number
}

const MAX_IM_SENDER_DISPLAY_UNITS = 16
const MAX_ILINK_LOCAL_LEN = 12
const MAX_OPAQUE_ID_LEN = 14
const ILINK_SENDER_RE = /^([^\s@]+)@im\.(?:wechat|bot)$/i
const OPAQUE_ID_PREFIX_RE = /^(?:ou|on|oc|cli|wxid|user)[_-][A-Za-z0-9_-]{8,}$/i
const OPAQUE_ASCII_TOKEN_RE = /^[A-Za-z0-9._-]+$/

function isKnownProvider(key: string): key is BotWebhookProvider {
  return isBotWebhookProvider(key)
}

function cleanText(value: unknown, maxLen: number): string {
  if (typeof value !== "string") return ""
  return value.replace(/\s+/g, " ").trim().slice(0, maxLen)
}

function codePointDisplayUnits(cp: number): number {
  return (cp >= 0x2600 && cp <= 0x27bf) || cp >= 0x2e80 ? 2 : 1
}

function isOpaqueImIdentifier(value: string): boolean {
  if (/\s/.test(value) || value.startsWith("@") || value.length <= MAX_OPAQUE_ID_LEN) {
    return false
  }
  if (OPAQUE_ID_PREFIX_RE.test(value)) return true
  if (!OPAQUE_ASCII_TOKEN_RE.test(value)) return false
  return /\d/.test(value) || value.length >= 20
}

export function formatImSenderLabel(raw: string): string {
  const sender = cleanText(raw, 120)
  if (!sender) return ""

  const ilinkMatch = ILINK_SENDER_RE.exec(sender)
  if (ilinkMatch) {
    const localId = ilinkMatch[1]
    return localId.length > MAX_ILINK_LOCAL_LEN
      ? `${localId.slice(0, 6)}…${localId.slice(-4)}`
      : localId
  }

  if (isOpaqueImIdentifier(sender)) {
    return `${sender.slice(0, 7)}…${sender.slice(-4)}`
  }

  let totalUnits = 0
  for (const ch of sender) {
    totalUnits += codePointDisplayUnits(ch.codePointAt(0) ?? 0)
  }
  if (totalUnits <= MAX_IM_SENDER_DISPLAY_UNITS) {
    return sender
  }

  let usedUnits = 0
  let prefix = ""
  for (const ch of sender) {
    const units = codePointDisplayUnits(ch.codePointAt(0) ?? 0)
    if (usedUnits + units > MAX_IM_SENDER_DISPLAY_UNITS - 1) break
    prefix += ch
    usedUnits += units
  }
  return `${prefix.trimEnd()}…`
}

function formatProviderSource(provider: string | undefined, fallbackName: string | undefined, defaultLabel: string): string {
  const key = provider?.trim().toLowerCase()
  if (key && key !== "custom" && isKnownProvider(key)) {
    return getWebhookProviderLabel(key)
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
    const title = cleanText(payload.title, 180) || msg.community_schedule_default_title()
    return {
      id: event.id,
      eventKind: "schedule",
      source: msg.community_schedule_heading(),
      summary: title,
      createdAt: event.createdAt,
    }
  }

  if (reason === "webhook") {
    const provider = cleanText(payload.provider, 40) || undefined
    const source = formatProviderSource(
      provider,
      cleanText(payload.triggerName, 48),
      msg.community_bots_private_event_app_trigger(),
    )
    const summary = cleanText(payload.summary, 180)
      || cleanText(payload.eventType, 120)
      || msg.community_bots_private_event_trigger_ran()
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
    const source = formatProviderSource(
      platform,
      cleanText(payload.triggerName, 48),
      msg.community_bots_triggers_tab_messaging(),
    )
    const rawSender = cleanText(payload.senderLabel, 120)
    const sender = formatImSenderLabel(rawSender)
    const body = cleanText(payload.summary, 160)
    const summary = sender && body
      ? `${sender}: ${body}`.slice(0, 180)
      : body || sender || cleanText(payload.triggerName, 120) || msg.community_bots_private_event_message_received()
    const summaryTitle = rawSender !== sender
      ? (rawSender && body ? `${rawSender}: ${body}`.slice(0, 220) : rawSender || undefined)
      : undefined
    return {
      id: event.id,
      eventKind: "im",
      source,
      summary,
      ...(summaryTitle ? { summaryTitle } : {}),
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
  if (/^Created the group/i.test(content)) return "users"
  if (/^Removed | left the group/i.test(content) && !/^Removed \S+ on \//i.test(content)) {
    return "user-minus"
  }
  if (/^(?:Sent message to|Sent DM to|Received DM from) /i.test(content)) return "message"
  if (/^(Marked|Added|Removed|Tagged) /i.test(content)) return "check"
  if (/^(Renamed|Cleared|Created|Updated|Deleted) /i.test(content)) return "pencil"
  return "user-plus"
}

const BOT_DM_LOG_RE = /^(?:Received|Sent) DM (from|to) @([^:\n]+#\d{4,})(?::\s*(.*))?$/i

export function mutedSystemEventFromMessage(
  m: Pick<Msg, "id" | "content" | "authorId" | "authorName" | "authorAvatar" | "createdAt" | "systemKind" | "botMemoryUpdate"> & { avatarSeed?: string },
): PrivateEventItem {
  if (m.botMemoryUpdate) {
    const rawActor = cleanText(m.authorName, 60)
    const source = rawActor && rawActor.toLowerCase() !== "unknown" ? rawActor : ""
    const summary = m.botMemoryUpdate.memoryChanged
      ? msg.community_bots_private_event_updated_memory()
      : msg.community_bots_private_event_updated_notes()
    return {
      id: m.id,
      eventKind: "system",
      ...(m.authorId ? { actorId: m.authorId } : {}),
      ...(m.authorAvatar ? { actorAvatar: m.authorAvatar } : {}),
      ...(m.avatarSeed ? { actorAvatarSeed: m.avatarSeed } : {}),
      source,
      summary,
      systemIcon: "memory",
      memoryUpdate: m.botMemoryUpdate,
      createdAt: m.createdAt ?? "",
    }
  }
  const rawContent = cleanText(m.content, 240)
  const dmLogMatch = BOT_DM_LOG_RE.exec(rawContent)
  if (dmLogMatch) {
    const direction = dmLogMatch[1]!.toLowerCase() === "to" ? "to" : "from"
    const rawHandle = dmLogMatch[2]!.trim()
    const parsed = parseNameAndTag(rawHandle)
    const preview = (dmLogMatch[3] ?? "").trim()
    if (parsed) {
      const fullHandle = `@${parsed.name}#${parsed.discriminator}`
      const summaryTitle = preview
        ? `${direction} ${fullHandle}: ${preview}`
        : `${direction} ${fullHandle}`
      return {
        id: m.id,
        eventKind: "system",
        source: "DM",
        summary: preview,
        summaryTitle,
        systemIcon: "alook-dm",
        dmPeer: {
          direction,
          name: parsed.name,
          discriminator: parsed.discriminator,
          fullHandle,
        },
        createdAt: m.createdAt ?? "",
      }
    }
  }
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
