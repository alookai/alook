"use client"

import { Calendar, CalendarDays, InfoIcon, Link2, MessageSquare, MoreHorizontal } from "@/components/icons/lucide"
import { formatMessageTime } from "@/lib/community/format-time"
import type { RenderMsg } from "@/lib/community/models/message"
import { extractPrivateEventFromEmbeds, type PrivateEventKind } from "@alook/shared"

const PRIVATE_EVENT_ICON = {
  calendar: Calendar,
  schedule: CalendarDays,
  webhook: Link2,
  im: MessageSquare,
  system: InfoIcon,
} as const satisfies Record<PrivateEventKind, typeof InfoIcon>

function gutterClassName(avatarSize: number): string {
  return avatarSize === 32
    ? "flex h-4.5 w-8 shrink-0 items-center justify-end pr-0.5 text-muted-foreground/55"
    : "flex h-4.5 w-10 shrink-0 items-center justify-end pr-0.5 text-muted-foreground/55"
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
  const Icon = PRIVATE_EVENT_ICON[eventKind]
  const source = privateEvent?.source.trim() ?? ""
  const summary = privateEvent?.summary.trim() || m.content?.trim() || ""
  const showSource = Boolean(source && source.toLowerCase() !== summary.toLowerCase())
  const timeLabel = m.createdAt ? formatMessageTime(m.createdAt) : ""

  return (
    <div
      data-private-system-event={eventKind}
      className="flex cursor-default select-text items-start gap-2 text-xs leading-4.5 text-muted-foreground"
    >
      <span
        aria-hidden
        className={gutterClassName(avatarSize)}
        style={gutterStyle(avatarSize)}
      >
        <Icon className="size-3.5 shrink-0" />
      </span>
      <p className="m-0 min-w-0 flex-1 wrap-break-word">
        {showSource ? (
          <>
            <span className="font-medium text-muted-foreground/90">{source}</span>
            <span aria-hidden className="mx-1.5 select-none text-muted-foreground/40">·</span>
          </>
        ) : null}
        <span className="text-muted-foreground/75">{summary}</span>
        {timeLabel ? (
          <time
            className="ml-1.5 whitespace-nowrap text-xs tabular-nums text-muted-foreground/50"
            suppressHydrationWarning
          >
            {timeLabel}
          </time>
        ) : null}
      </p>
    </div>
  )
}

export function MutedSystemEventFoldRow({
  count,
  firstAt,
  lastAt,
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
  const firstLabel = firstAt ? formatMessageTime(firstAt) : ""
  const lastLabel = lastAt ? formatMessageTime(lastAt) : ""
  const range = firstLabel && lastLabel && firstLabel !== lastLabel
    ? `${firstLabel} – ${lastLabel}`
    : firstLabel || lastLabel
  const noun = count === 1 ? "private event" : "private events"
  const label = expanded
    ? `Hide ${count} earlier ${noun}`
    : `${count} earlier ${noun}${range ? ` (${range})` : ""}`

  return (
    <div
      data-private-system-event-fold={expanded ? "expanded" : "collapsed"}
      className="flex items-start gap-2 text-xs leading-4.5 text-muted-foreground"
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
        className="min-w-0 cursor-pointer text-left text-xs leading-4.5 text-muted-foreground/65 transition-colors hover:text-muted-foreground focus-visible:rounded focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
      >
        {label}
      </button>
    </div>
  )
}
