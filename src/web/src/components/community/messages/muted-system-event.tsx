"use client"

import { CalendarDays, InfoIcon, Link2, MessageSquare, MoreHorizontal } from "@/components/icons/lucide"
import { WebhookProviderIcon } from "@/components/community/bots/webhook-provider-icon"
import { formatMessageTime } from "@/lib/community/format-time"
import type { RenderMsg } from "@/lib/community/models/message"
import {
  BOT_WEBHOOK_PROVIDERS,
  extractPrivateEventFromEmbeds,
  type BotWebhookProvider,
  type PrivateEventKind,
} from "@alook/shared"

const KNOWN_WEBHOOK_PROVIDERS = new Set<string>(BOT_WEBHOOK_PROVIDERS)

function isKnownWebhookProvider(value: string | undefined): value is BotWebhookProvider {
  return Boolean(value && KNOWN_WEBHOOK_PROVIDERS.has(value))
}

function PrivateEventIcon({
  eventKind,
  provider,
}: {
  eventKind: PrivateEventKind
  provider?: string
}) {
  if (isKnownWebhookProvider(provider)) {
    return (
      <span data-private-event-provider={provider} className="inline-flex shrink-0 opacity-70 saturate-50">
        <WebhookProviderIcon provider={provider} className="size-3.5 shrink-0" />
      </span>
    )
  }
  if (eventKind === "schedule") {
    return <CalendarDays className="size-3.5 shrink-0 text-muted-foreground/55" />
  }
  if (eventKind === "webhook") {
    return <Link2 className="size-3.5 shrink-0 text-muted-foreground/55" />
  }
  if (eventKind === "im") {
    return <MessageSquare className="size-3.5 shrink-0 text-muted-foreground/55" />
  }
  return <InfoIcon className="size-3.5 shrink-0 text-muted-foreground/55" />
}

function gutterClassName(avatarSize: number): string {
  return avatarSize === 32
    ? "flex h-5 w-8 shrink-0 items-center justify-end pr-0.5 text-muted-foreground/55"
    : "flex h-5 w-10 shrink-0 items-center justify-end pr-0.5 text-muted-foreground/55"
}

function gutterStyle(avatarSize: number): { width: number } | undefined {
  return avatarSize !== 40 && avatarSize !== 32 ? { width: avatarSize } : undefined
}

export function MutedSystemEventRow({
  m,
  avatarSize = 40,
}: {
  m: RenderMsg
  avatarSize?: number
}) {
  const privateEvent = m.privateEvent ?? extractPrivateEventFromEmbeds(m.embeds).event
  const eventKind: PrivateEventKind = privateEvent?.eventKind ?? "system"
  const source = privateEvent?.source.trim() ?? ""
  const summary = privateEvent?.summary.trim() || m.content?.trim() || ""
  const showSource = Boolean(source && source.toLowerCase() !== summary.toLowerCase())
  const timeLabel = m.createdAt ? formatMessageTime(m.createdAt) : ""

  return (
    <div
      data-private-system-event={eventKind}
      className="flex h-5 min-w-0 cursor-default select-text items-center gap-2 text-xs text-muted-foreground"
    >
      <span
        aria-hidden
        className={gutterClassName(avatarSize)}
        style={gutterStyle(avatarSize)}
      >
        <PrivateEventIcon eventKind={eventKind} provider={privateEvent?.provider} />
      </span>
      <div className="flex min-w-0 flex-1 items-center gap-1.5 overflow-hidden">
        {showSource ? (
          <span className="shrink-0 whitespace-nowrap font-medium text-muted-foreground/85">{source}</span>
        ) : null}
        <span className="min-w-0 truncate text-muted-foreground/65" title={summary}>
          {summary}
        </span>
        {timeLabel ? (
          <time
            className="shrink-0 whitespace-nowrap text-xs tabular-nums text-muted-foreground/45"
            suppressHydrationWarning
          >
            {timeLabel}
          </time>
        ) : null}
      </div>
    </div>
  )
}

export function MutedSystemEventFoldRow({
  count,
  expanded,
  avatarSize = 40,
  onToggle,
}: {
  count: number
  firstAt?: string
  lastAt?: string
  expanded: boolean
  avatarSize?: number
  onToggle: () => void
}) {
  const noun = count === 1 ? "event" : "events"
  const label = expanded
    ? `Hide ${count} earlier ${noun}`
    : `${count} earlier ${noun}`

  return (
    <div
      data-private-system-event-fold={expanded ? "expanded" : "collapsed"}
      className="flex h-5 min-w-0 items-center gap-2 text-xs text-muted-foreground"
    >
      <span
        aria-hidden
        className={gutterClassName(avatarSize)}
        style={gutterStyle(avatarSize)}
      >
        <MoreHorizontal className="size-3.5 shrink-0" />
      </span>
      <button
        type="button"
        onClick={onToggle}
        aria-expanded={expanded}
        className="min-w-0 cursor-pointer truncate text-left text-xs text-muted-foreground/60 transition-colors hover:text-muted-foreground focus-visible:rounded focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
      >
        {label}
      </button>
    </div>
  )
}
