"use client"

import type { ReactNode } from "react"
import * as m from "#paraglide/messages"
import { getLocale } from "#paraglide/runtime"
import {
  BOT_WEBHOOK_PROVIDER_META,
  formatCanonicalMessageRef,
  lookupKnownBotErrorTitle,
  type BotWebhookProvider,
} from "@alook/shared"
import { useIsMobile } from "@/hooks/use-mobile"
import { runtimeLabel } from "@/lib/community/bots/runtime-label"
import { getWebhookProviderLabel } from "@/lib/community/bots/webhook-provider-copy"
import { parseDisplayRefParts } from "@/lib/community/messages/channel-ref"
import { tid } from "@/lib/community/testids"
import { Dialog, DialogContent, DialogTitle, DialogTrigger } from "@/components/ui/dialog"
import { ScrollArea } from "@/components/ui/scroll-area"
import {
  Tooltip,
  TooltipContent,
  TooltipTrigger,
} from "@/components/ui/tooltip"
import type { AuditEvent, AuditKind } from "@/lib/community/models/audit"
import {
  formatAlookAuditCommand,
  formatAuditToolName,
} from "@/lib/community/bots/audit-event-summary"
import { formatImSenderLabel } from "@/lib/community/private-events"

export function BotActivityRow({ event }: { event: AuditEvent }) {
  return (
    <div
      data-slot="bot-activity-row"
      data-testid="bot-activity-row"
      className="group grid min-h-11 grid-cols-[64px_56px_minmax(0,1fr)] items-center gap-x-3 px-4 hover:bg-accent/30 sm:min-h-0 sm:items-baseline sm:py-1.5"
    >
      <time
        dateTime={event.createdAt}
        title={new Date(event.createdAt).toLocaleString(getLocale())}
        className="font-mono text-2xs tabular-nums text-muted-foreground/70"
      >
        {formatClock(event.createdAt)}
      </time>
      <KindTag kind={event.kind} />
      <div className="min-w-0 text-left">
        <RowBody event={event} />
      </div>
    </div>
  )
}

function KindTag({ kind }: { kind: AuditKind }) {
  const { label, tone } = kindMeta(kind)
  return (
    <span
      className={`select-none font-mono text-2xs font-medium uppercase tracking-wider ${tone}`}
      aria-label={label}
    >
      {label}
    </span>
  )
}

function kindMeta(kind: AuditKind): { label: string; tone: string } {
  if (kind === "cli_invocation") return { label: m.community_bots_activity_kind_action(), tone: "text-foreground/70" }
  if (kind === "tool_call") return { label: m.community_bots_activity_kind_tool(), tone: "text-muted-foreground" }
  if (kind === "text") return { label: m.community_bots_activity_kind_text(), tone: "text-foreground/70" }
  if (kind === "turn_interrupt") return { label: m.community_bots_activity_kind_stop(), tone: "text-foreground/70" }
  if (kind === "wake_trigger") return { label: m.community_bots_activity_kind_event(), tone: "text-foreground/70" }
  if (kind === "session_reset") return { label: m.community_bots_activity_kind_reset(), tone: "text-foreground/70" }
  if (kind === "nap") return { label: m.community_bots_activity_kind_reset(), tone: "text-foreground/70" }
  if (kind === "model_changed") return { label: m.community_bots_activity_kind_model(), tone: "text-foreground/70" }
  if (kind === "provider_changed") {
    return { label: m.agents_hub_dir_heading_accent(), tone: "text-foreground/70" }
  }
  if (kind === "error") return { label: m.community_bots_activity_kind_error(), tone: "text-destructive" }
  return { label: m.community_bots_activity_kind_think(), tone: "text-muted-foreground/70" }
}

function getLifecycleText(kind: AuditKind): { lead: string; detail: string } | null {
  if (kind === "turn_interrupt") {
    return {
      lead: m.community_bots_activity_stopping_lead(),
      detail: m.community_bots_activity_stopping_detail(),
    }
  }
  if (kind === "session_reset") {
    return {
      lead: m.community_bots_activity_fresh_requested_lead(),
      detail: m.community_bots_activity_fresh_requested_detail(),
    }
  }
  if (kind === "nap") {
    return {
      lead: m.community_bots_activity_fresh_started_lead(),
      detail: m.community_bots_activity_fresh_started_detail(),
    }
  }
  return null
}

function formatWakeChannelRef(rawChannel: string, seq?: number | null): string {
  const canonical = typeof seq === "number" && Number.isSafeInteger(seq) && seq > 0
    ? formatCanonicalMessageRef(rawChannel, seq)
    : rawChannel
  const parts = parseDisplayRefParts(canonical)
  const label = parts.showIcon && parts.icon !== "group" && parts.serverPrefix
    ? `#${parts.label}`
    : parts.label
  const base = parts.serverPrefix ? `${parts.serverPrefix} / ${label}` : label
  return parts.seqSuffix !== undefined ? `${base} #${parts.seqSuffix}` : base
}

function RowBody({ event }: { event: AuditEvent }) {
  if (event.kind === "cli_invocation") {
    const action = formatAlookAuditCommand(event.payload)
    return (
      <TruncatedAuditLog fullText={action}>
        {action}
      </TruncatedAuditLog>
    )
  }
  if (event.kind === "tool_call") {
    const p = event.payload as { name?: string; target?: string } | null
    const name = formatAuditToolName(event.payload)
    if (p?.target) {
      return (
        <TruncatedAuditLog fullText={`${name} · ${p.target}`}>
          {name} <span className="text-muted-foreground/60">·</span>{" "}
          <span className="text-muted-foreground">{p.target}</span>
        </TruncatedAuditLog>
      )
    }
    return <TruncatedAuditLog fullText={name}>{name}</TruncatedAuditLog>
  }
  const lifecycle = getLifecycleText(event.kind)
  if (lifecycle) {
    return (
      <TruncatedAuditLog fullText={`${lifecycle.lead} ${lifecycle.detail}`} data-testid={`bot-activity-event-${event.kind}`}>
        <span>{lifecycle.lead}</span>{" "}<span className="text-muted-foreground">{lifecycle.detail}</span>
      </TruncatedAuditLog>
    )
  }
  if (event.kind === "model_changed") {
    const p = event.payload as { from?: string | null; to?: string | null } | null
    // Developer-facing audit surface — print the RAW stored ids (no card-style
    // shortening), with the literal `default` standing in for `null`.
    const from = p?.from ?? "default"
    const to = p?.to ?? "default"
    return (
      <TruncatedAuditLog
        fullText={`${from} → ${to}`}
        data-testid="bot-activity-event-model_changed"
      >
        {from} <span className="text-muted-foreground/60">→</span> {to}
      </TruncatedAuditLog>
    )
  }
  if (event.kind === "provider_changed") {
    const p = event.payload as { from?: string; to?: string } | null
    const from = p?.from ? runtimeLabel(p.from) : "?"
    const to = p?.to ? runtimeLabel(p.to) : "?"
    return (
      <TruncatedAuditLog
        fullText={`${from} → ${to}`}
        data-testid="bot-activity-event-provider_changed"
      >
        {from} <span className="text-muted-foreground/60">→</span> {to}
      </TruncatedAuditLog>
    )
  }
  if (event.kind === "error") {
    const p = event.payload as {
      scope?: string
      code?: string
      message?: string
      model?: string | null
    } | null
    const message = p?.message || m.errors_global_title()
    const codeLabel = p?.code ? lookupKnownBotErrorTitle(p.code) : undefined
    const detail = [codeLabel, p?.model].filter(Boolean).join(" · ")
    return (
      <TruncatedAuditLog
        fullText={detail ? `${message} · ${detail}` : message}
        data-testid="bot-activity-event-error"
      >
        <span className="text-destructive">{message}</span>
        {detail ? (
          <>
            {" "}
            <span className="text-muted-foreground/60">·</span>{" "}
            <span className="text-2xs text-muted-foreground/70">{detail}</span>
          </>
        ) : null}
      </TruncatedAuditLog>
    )
  }
  if (event.kind === "wake_trigger") {
    const p = event.payload as {
      channel?: string | null
      seq?: number | null
      senderHandle?: string
      reason?: "unread" | "mention" | "webhook" | "schedule" | "im"
      triggerName?: string
      provider?: string
      platform?: string
      senderLabel?: string
      chatLabel?: string
      summary?: string
      title?: string
    } | null
    if (p?.reason === "im") {
      const platformLabel =
        p.platform && Object.hasOwn(BOT_WEBHOOK_PROVIDER_META, p.platform)
          ? getWebhookProviderLabel(p.platform as BotWebhookProvider)
          : p.triggerName?.trim() || m.community_bots_triggers_tab_messaging()
      const chatLabel = p.chatLabel?.trim() || null
      const senderLabel = p.senderLabel?.trim() || m.community_bots_activity_unknown_sender()
      const displaySenderLabel = formatImSenderLabel(senderLabel) || senderLabel
      const summary = p.summary?.trim() || ""
      const header = chatLabel
        ? `${platformLabel} · ${chatLabel} · ${senderLabel}`
        : `${platformLabel} · ${senderLabel}`
      const detail = summary ? `${header} — ${summary}` : header
      return (
        <TruncatedAuditLog fullText={detail} data-testid="bot-activity-event-wake_trigger">
          {platformLabel} <span className="text-muted-foreground/60">·</span>{" "}
          {chatLabel ? (
            <>
              {chatLabel} <span className="text-muted-foreground/60">·</span>{" "}
            </>
          ) : null}
          {displaySenderLabel}
          {summary ? (
            <>
              {" "}
              <span className="text-muted-foreground/60">—</span>{" "}
              <span className="text-muted-foreground">{summary}</span>
            </>
          ) : null}
        </TruncatedAuditLog>
      )
    }
    if (p?.reason === "webhook") {
      const providerLabel =
        p.provider &&
        p.provider !== "generic" &&
        Object.hasOwn(BOT_WEBHOOK_PROVIDER_META, p.provider)
          ? getWebhookProviderLabel(p.provider as BotWebhookProvider)
          : null
      const triggerName = p.triggerName?.trim() || m.community_bots_activity_trigger_fallback()
      const showProvider = Boolean(
        providerLabel && providerLabel.toLowerCase() !== triggerName.toLowerCase(),
      )
      const source = showProvider ? `${providerLabel} · ${triggerName}` : triggerName
      const summary = p.summary?.trim() || ""
      const detail = summary
        ? m.community_bots_activity_triggered_by_summary({ source, summary })
        : m.community_bots_activity_triggered_by_source({ source })
      return (
        <TruncatedAuditLog fullText={detail} data-testid="bot-activity-event-wake_trigger">
          <span className="text-muted-foreground">{m.community_bots_activity_triggered_by()}</span>{" "}
          {showProvider ? (
            <>
              {providerLabel} <span className="text-muted-foreground/60">·</span> {triggerName}
            </>
          ) : (
            triggerName
          )}
          {summary ? (
            <>
              {" "}
              <span className="text-muted-foreground/60">—</span>{" "}
              <span className="text-muted-foreground">{summary}</span>
            </>
          ) : null}
        </TruncatedAuditLog>
      )
    }
    if (p?.reason === "schedule") {
      const title = p.title?.trim() || m.community_schedule_default_title()
      const rawChannel = p.channel?.trim() || null
      const channelLabel = rawChannel ? formatWakeChannelRef(rawChannel, p.seq) : null
      const detail = channelLabel
        ? m.community_bots_activity_scheduled_in_detail({ title, channel: channelLabel })
        : m.community_bots_activity_scheduled_detail({ title })
      return (
        <TruncatedAuditLog fullText={detail} data-testid="bot-activity-event-wake_trigger">
          <span className="text-muted-foreground">{m.community_bots_activity_scheduled()}</span>{" "}
          <span className="text-muted-foreground/60">·</span> {title}
          {channelLabel ? (
            <>
              {" "}
              <span className="text-muted-foreground">{m.community_bots_activity_in_prep()}</span> {channelLabel}
            </>
          ) : null}
        </TruncatedAuditLog>
      )
    }
    const sender = p?.senderHandle ?? m.community_bots_activity_sender_unavailable()
    const rawChannel = p?.channel?.trim() || null
    const channelLabel = rawChannel
      ? formatWakeChannelRef(rawChannel, p?.seq)
      : m.community_bots_activity_conversation_unavailable()
    const verb =
      p?.reason === "mention"
        ? m.community_bots_activity_mentioned_by()
        : m.community_bots_activity_woken_by()
    const detail = m.community_bots_activity_wake_detail({ verb, sender, channel: channelLabel })
    return (
      <TruncatedAuditLog fullText={detail} data-testid="bot-activity-event-wake_trigger">
        <span className="text-muted-foreground">{verb}</span> {sender}{" "}
        <span className="text-muted-foreground">{m.community_bots_activity_in_prep()}</span> {channelLabel}
      </TruncatedAuditLog>
    )
  }
  const p = event.payload as { text?: string; truncated?: boolean; chars?: number } | null
  const text = p?.text ?? ""
  const truncated = p?.truncated ?? false
  const chars = p?.chars ?? countCodepoints(text)
  const omittedChars = truncated ? Math.max(0, chars - countCodepoints(text)) : 0
  const omittedNote =
    omittedChars === 1
      ? m.community_bots_activity_omitted_char_one({ count: omittedChars })
      : m.community_bots_activity_omitted_char_other({ count: omittedChars })
  const fullText = omittedChars > 0 ? `${text}\n${omittedNote}` : text
  if (event.kind === "text") {
    return (
      <div className="flex min-w-0 items-center gap-2" data-testid="bot-activity-event-text">
        <TruncatedAuditLog fullText={fullText}>
          {text || m.community_bots_activity_text_unavailable()}
        </TruncatedAuditLog>
        {truncated && (
          <span className="shrink-0 text-2xs text-muted-foreground">
            {m.community_bots_activity_truncated()}
          </span>
        )}
      </div>
    )
  }
  return (
    <TruncatedAuditLog
      fullText={fullText}
      className="text-13 text-muted-foreground"
    >
      {text}
    </TruncatedAuditLog>
  )
}

function TruncatedAuditLog({
  children,
  fullText,
  className = "",
  ...props
}: {
  children: ReactNode
  fullText: string
  className?: string
  "data-testid"?: string
}) {
  const mobile = useIsMobile()
  const trigger = (
    <button
      type="button"
      data-activity-tooltip-trigger
      className="block min-h-11 w-full min-w-0 cursor-default rounded-sm text-left outline-none focus-visible:ring-2 focus-visible:ring-ring focus-visible:ring-offset-1 sm:min-h-0"
    >
      <span
        className={`block truncate font-mono text-13 leading-snug text-foreground ${className}`}
        {...props}
      >
        {children}
      </span>
    </button>
  )
  if (mobile) return (
    <Dialog>
      <DialogTrigger render={trigger} />
      <DialogContent>
        <DialogTitle className="pr-11">{m.community_bots_activity_details_title()}</DialogTitle>
        <ScrollArea
          className="rounded-none"
          viewportProps={{ "data-testid": tid.botActivityDetail }}
          viewportClassName="max-h-[calc(var(--app-overlay-safe-height)-8rem)] select-text whitespace-pre-wrap wrap-break-word font-mono text-xs leading-relaxed"
        >
          {fullText}
        </ScrollArea>
      </DialogContent>
    </Dialog>
  )
  return (
    <Tooltip>
      <TooltipTrigger closeOnClick={false} render={trigger} />
      <TooltipContent
        role="tooltip"
        side="bottom"
        align="start"
        className="max-w-[min(32rem,calc(var(--app-safe-width)-2rem))] overflow-hidden p-0 font-mono text-xs leading-relaxed"
      >
        <ScrollArea
          viewportClassName="max-h-[min(24rem,calc(var(--app-overlay-safe-height)-2rem))] select-text whitespace-pre-wrap wrap-break-word"
          contentClassName="px-3 py-1.5"
        >
          {fullText}
        </ScrollArea>
      </TooltipContent>
    </Tooltip>
  )
}

/** Count Unicode codepoints (matches daemon's `truncateThinking` chars). */
function countCodepoints(s: string): number {
  return [...s].length
}

/** HH:MM:SS in local time — the reader is looking at their own workday. */
function formatClock(iso: string): string {
  const d = new Date(iso)
  const h = String(d.getHours()).padStart(2, "0")
  const m = String(d.getMinutes()).padStart(2, "0")
  const s = String(d.getSeconds()).padStart(2, "0")
  return `${h}:${m}:${s}`
}
