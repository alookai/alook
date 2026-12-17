"use client"

import { memo, useMemo, type ReactNode } from "react"
import type React from "react"
import { CalendarDays, Check, ChevronRight, InfoIcon, Link2, MessageSquare, MessagesSquare, Pencil, UserMinus, UserPlus, Users } from "@/components/icons/lucide"
import { AlookLogoMark } from "@/components/brand/alook-logo-mark"
import { WebhookProviderIcon } from "@/components/community/bots/webhook-provider-icon"
import { ChannelRefPill } from "@/components/community/messages/markdown/channel-ref-pill"
import { MentionPill } from "@/components/community/messages/markdown/inline-marks"
import { formatMessageTime } from "@/lib/community/format-time"
import { parseChannelRefDestination } from "@/lib/community/messages/channel-ref"
import type { PrivateEventItem, PrivateEventKind, SystemEventIconKind } from "@/lib/community/private-events"
import { BOT_WEBHOOK_PROVIDERS, extractChannelRefsFromText, type BotWebhookProvider } from "@alook/shared"

function renderSystemSummaryWithRefs(summary: string): ReactNode {
  const refs = extractChannelRefsFromText(summary)
  if (refs.length === 0) return summary
  let lastEmitted = 0
  let searchCursor = 0
  let hasRef = false
  const parts: ReactNode[] = []
  for (const token of refs) {
    const index = summary.indexOf(token, searchCursor)
    if (index < 0) continue
    searchCursor = index + token.length
    if (!parseChannelRefDestination(token)) continue
    hasRef = true
    if (index > lastEmitted) {
      parts.push(summary.slice(lastEmitted, index))
    }
    parts.push(<ChannelRefPill key={`${index}:${token}`}>{token}</ChannelRefPill>)
    lastEmitted = searchCursor
  }
  if (!hasRef) return summary
  if (lastEmitted < summary.length) parts.push(summary.slice(lastEmitted))
  return parts
}

const KNOWN_WEBHOOK_PROVIDERS = new Set<string>(BOT_WEBHOOK_PROVIDERS)

function isKnownWebhookProvider(value: string | undefined): value is BotWebhookProvider {
  return Boolean(value && KNOWN_WEBHOOK_PROVIDERS.has(value))
}

function PrivateEventIcon({
  eventKind,
  provider,
  systemIcon,
}: {
  eventKind: PrivateEventKind
  provider?: string
  systemIcon?: SystemEventIconKind
}) {
  if (isKnownWebhookProvider(provider)) {
    return (
      <span
        data-private-event-provider={provider}
        className="inline-flex shrink-0 text-foreground/80 opacity-55"
      >
        <WebhookProviderIcon provider={provider} className="size-3.5 shrink-0" />
      </span>
    )
  }
  if (eventKind === "schedule") {
    return <CalendarDays className="size-3.5 shrink-0 text-muted-foreground/65" />
  }
  if (eventKind === "webhook") {
    return <Link2 className="size-3.5 shrink-0 text-muted-foreground/65" />
  }
  if (eventKind === "im") {
    return <MessageSquare className="size-3.5 shrink-0 text-muted-foreground/65" />
  }
  if (systemIcon === "alook-dm") {
    return (
      <span
        data-private-event-provider="alook"
        className="inline-flex shrink-0"
      >
        <AlookLogoMark characterOnly className="size-3.5 shrink-0" />
      </span>
    )
  }
  if (systemIcon === "thread") {
    return <MessagesSquare className="size-3.5 shrink-0 text-muted-foreground/65" />
  }
  if (systemIcon === "users") {
    return <Users className="size-3.5 shrink-0 text-muted-foreground/65" />
  }
  if (systemIcon === "user-plus") {
    return <UserPlus className="size-3.5 shrink-0 text-muted-foreground/65" />
  }
  if (systemIcon === "user-minus") {
    return <UserMinus className="size-3.5 shrink-0 text-muted-foreground/65" />
  }
  if (systemIcon === "pencil") {
    return <Pencil className="size-3.5 shrink-0 text-muted-foreground/65" />
  }
  if (systemIcon === "message") {
    return <MessageSquare className="size-3.5 shrink-0 text-muted-foreground/65" />
  }
  if (systemIcon === "check") {
    return <Check className="size-3.5 shrink-0 text-muted-foreground/65" />
  }
  return <InfoIcon className="size-3.5 shrink-0 text-muted-foreground/65" />
}

function gutterClassName(avatarSize: number): string {
  return avatarSize === 32 ? "h-5 w-8 shrink-0" : "h-5 w-10 shrink-0"
}

function gutterStyle(avatarSize: number): { width: number } | undefined {
  return avatarSize !== 40 && avatarSize !== 32 ? { width: avatarSize } : undefined
}

export const MutedSystemEventRow = memo(function MutedSystemEventRow({
  event,
  avatarSize = 40,
  onOpenProfile,
}: {
  event: PrivateEventItem
  avatarSize?: number
  onOpenProfile?: (name: string, e: React.MouseEvent, discriminator?: string) => void
}) {
  const source = event.source.trim()
  const summary = event.summary.trim()
  const dmPeer = event.dmPeer
  const showSource = Boolean(source && (dmPeer || source.toLowerCase() !== summary.toLowerCase()))
  const repeatCount = event.repeatCount && event.repeatCount > 1 ? event.repeatCount : null
  const timeLabel = useMemo(
    () => (event.createdAt ? formatMessageTime(event.createdAt) : ""),
    [event.createdAt],
  )

  return (
    <div
      data-private-system-event={event.eventKind}
      className="flex h-5 min-w-0 cursor-default select-text items-center gap-2 text-xs text-muted-foreground"
    >
      {avatarSize > 0 ? (
        <span
          aria-hidden
          className={gutterClassName(avatarSize)}
          style={gutterStyle(avatarSize)}
        />
      ) : null}
      <div className="flex min-w-0 flex-1 items-center gap-1.5 overflow-hidden">
        <PrivateEventIcon eventKind={event.eventKind} provider={event.provider} systemIcon={event.systemIcon} />
        {showSource ? (
          <span className="shrink-0 whitespace-nowrap font-medium text-muted-foreground">{source}</span>
        ) : null}
        {dmPeer ? (
          <span
            className="inline-flex min-w-0 items-center gap-1 overflow-hidden text-muted-foreground"
            title={event.summaryTitle ?? summary}
          >
            <span className="shrink-0">{dmPeer.direction}</span>
            <span className="inline-flex shrink-0 items-center">
              <MentionPill
                label={dmPeer.fullHandle}
                canonicalText={dmPeer.fullHandle}
                onClick={
                  onOpenProfile
                    ? (e) => onOpenProfile(dmPeer.name, e, dmPeer.discriminator)
                    : undefined
                }
              >
                @{dmPeer.name}
              </MentionPill>
            </span>
            {summary ? (
              <span className="min-w-0 flex-1 truncate">{summary}</span>
            ) : null}
          </span>
        ) : (
          <span className="min-w-0 truncate text-muted-foreground" title={event.summaryTitle ?? summary}>
            {event.eventKind === "system" ? renderSystemSummaryWithRefs(summary) : summary}
          </span>
        )}
        {repeatCount ? (
          <span
            data-private-event-repeat-count={repeatCount}
            className="shrink-0 whitespace-nowrap text-xs tabular-nums text-muted-foreground"
          >
            ×{repeatCount}
          </span>
        ) : null}
        {timeLabel ? (
          <time
            className="shrink-0 whitespace-nowrap text-xs tabular-nums text-muted-foreground"
            suppressHydrationWarning
          >
            {timeLabel}
          </time>
        ) : null}
      </div>
    </div>
  )
})

export const MutedSystemEventFoldRow = memo(function MutedSystemEventFoldRow({
  count,
  expanded,
  avatarSize = 40,
  groupId,
  onToggle,
  onToggleGroup,
}: {
  count: number
  expanded: boolean
  avatarSize?: number
  groupId?: string
  onToggle?: () => void
  onToggleGroup?: (groupId: string) => void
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
      {avatarSize > 0 ? (
        <span
          aria-hidden
          className={gutterClassName(avatarSize)}
          style={gutterStyle(avatarSize)}
        />
      ) : null}
      <button
        type="button"
        onClick={() => {
          if (onToggleGroup && groupId !== undefined) onToggleGroup(groupId)
          else onToggle?.()
        }}
        aria-expanded={expanded}
        className="-mx-1 flex h-5 min-w-0 cursor-pointer items-center gap-1.5 rounded-md px-1 text-left text-xs text-muted-foreground transition-colors hover:bg-accent/50 hover:text-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
      >
        <ChevronRight
          className={`size-3.5 shrink-0 text-muted-foreground/65 transition-transform duration-150 ${expanded ? "rotate-90" : ""}`}
        />
        <span className="min-w-0 truncate">{label}</span>
      </button>
    </div>
  )
})
