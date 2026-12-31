"use client"

import { common_action_hide } from "#paraglide/messages/common_action_hide"
import { community_messages_genui_card_label } from "#paraglide/messages/community_messages_genui_card_label"
import { common_action_show } from "#paraglide/messages/common_action_show"
import { community_messages_decision_answered } from "#paraglide/messages/community_messages_decision_answered"
import { community_messages_decision_collapse_aria } from "#paraglide/messages/community_messages_decision_collapse_aria"
import type { Ref } from "react"
import { Check, ChevronDown } from "@/components/icons/lucide"
import { Badge } from "@/components/ui/badge"
import { Card, CardContent } from "@/components/ui/card"
import { cn } from "@/lib/utils"

const SENT_REPLY_PREFIX = "alook:genui-reply:"

export type PersistedGenUiReply = {
  text: string
  title?: string
}

export function buildGenUiReplyKey(
  messageId?: string,
  surfaceKey?: string,
  viewerUserId?: string,
): string {
  const normalizedViewer = viewerUserId?.trim() || "anon"
  return messageId && surfaceKey ? `${normalizedViewer}:${surfaceKey}` : ""
}

export function readPersistedGenUiReply(replyKey: string): PersistedGenUiReply | null {
  if (!replyKey || typeof window === "undefined") return null
  try {
    const raw = window.localStorage.getItem(`${SENT_REPLY_PREFIX}${replyKey}`)
    if (!raw) return null
    if (raw.startsWith("{")) {
      try {
        const parsed: unknown = JSON.parse(raw)
        if (
          parsed
          && typeof parsed === "object"
          && !Array.isArray(parsed)
          && Object.hasOwn(parsed, "v")
          && Object.hasOwn(parsed, "text")
        ) {
          const rec = parsed as { v: unknown; text: unknown; title?: unknown }
          if (rec.v === 1 && typeof rec.text === "string" && rec.text.length > 0) {
            const rawTitle = Object.hasOwn(rec, "title") && typeof rec.title === "string"
              ? rec.title.trim()
              : ""
            return rawTitle ? { text: rec.text, title: rawTitle } : { text: rec.text }
          }
        }
      } catch {
        // Fall through to legacy plain-string reply text.
      }
    }
    return { text: raw }
  } catch {
    return null
  }
}

export function writePersistedGenUiReply(replyKey: string, text: string, title?: string): void {
  if (!replyKey || typeof window === "undefined") return
  try {
    const normalizedTitle = title?.trim()
    const payload = normalizedTitle
      ? JSON.stringify({ v: 1, text, title: normalizedTitle })
      : JSON.stringify({ v: 1, text })
    window.localStorage.setItem(`${SENT_REPLY_PREFIX}${replyKey}`, payload)
  } catch {
    // Ignore storage quota/private-mode errors.
  }
}

export function formatGenUiFallbackTitle(filename?: string): string {
  if (!filename) return community_messages_genui_card_label()
  const stem = filename
    .replace(/\.[a-z0-9]+$/i, "")
    .replace(/[-_]+/g, " ")
    .replace(/\s+/g, " ")
    .trim()
  if (!stem) return community_messages_genui_card_label()
  return stem.charAt(0).toUpperCase() + stem.slice(1)
}

export function formatGenUiReplySummary(text: string): string {
  return text.replace(/\s*\n+\s*/g, " · ").replace(/\s{2,}/g, " ").trim()
}

function GenUiAnsweredBadge() {
  return (
    <Badge variant="secondary" className="shrink-0 gap-1 text-2xs font-medium">
      <Check isAnimated={false} className="size-3 text-primary" aria-hidden />
      <span>{community_messages_decision_answered()}</span>
    </Badge>
  )
}

const TOGGLE_BASE_CLS =
  "cursor-pointer rounded-md transition-colors focus-visible:ring-2 focus-visible:ring-ring focus-visible:outline-none"

export function GenUiCollapsedCard({
  title,
  replyText,
  onExpand,
  toggleButtonRef,
}: {
  title: string
  replyText: string
  onExpand: () => void
  toggleButtonRef?: Ref<HTMLButtonElement>
}) {
  const summary = formatGenUiReplySummary(replyText)
  return (
    <Card
      size="sm"
      surface="sticker"
      role="region"
      aria-label={title}
      data-genui-surface=""
      data-collapsed="true"
      data-base-ui-swipe-ignore="x"
      data-swipe-ignore=""
      className="w-full max-w-lg min-w-0"
    >
      <CardContent className="flex flex-col gap-1.5">
        <button
          ref={toggleButtonRef}
          type="button"
          data-genui-toggle=""
          aria-expanded={false}
          onClick={onExpand}
          className={cn(
            TOGGLE_BASE_CLS,
            "flex min-h-11 w-full flex-col justify-center gap-1.5 text-left hover:text-foreground sm:min-h-0",
          )}
        >
          <span className="flex min-h-7 w-full items-center justify-between gap-2">
            <span className="flex min-w-0 flex-1 items-center gap-2">
              <span className="min-w-0 truncate text-sm font-semibold leading-snug tracking-tight text-foreground">
                {title}
              </span>
              <GenUiAnsweredBadge />
            </span>
            <span className="inline-flex shrink-0 items-center gap-1 text-xs font-medium text-muted-foreground">
              <span>{common_action_show()}</span>
              <ChevronDown isAnimated={false} className="size-4" aria-hidden />
            </span>
          </span>
          {summary && (
            <span
              data-genui-reply-status="sent"
              title={replyText}
              className="w-full min-w-0 truncate text-xs leading-snug text-muted-foreground"
            >
              {summary}
            </span>
          )}
        </button>
      </CardContent>
    </Card>
  )
}

export function GenUiExpandedReviewBar({
  title,
  replyText,
  onCollapse,
  toggleButtonRef,
}: {
  title: string
  replyText: string
  onCollapse: () => void
  toggleButtonRef?: Ref<HTMLButtonElement>
}) {
  const summary = formatGenUiReplySummary(replyText)
  return (
    <div data-genui-review-bar="" className="flex min-w-0 items-center justify-between gap-2">
      <div className="flex min-w-0 flex-1 items-center gap-2">
        <GenUiAnsweredBadge />
        {summary && (
          <span
            data-genui-reply-status="sent"
            title={replyText}
            className="min-w-0 truncate text-xs leading-snug text-muted-foreground"
          >
            {summary}
          </span>
        )}
      </div>
      <button
        ref={toggleButtonRef}
        type="button"
        data-genui-toggle=""
        aria-expanded={true}
        aria-label={community_messages_decision_collapse_aria({ title })}
        onClick={onCollapse}
        className={cn(
          TOGGLE_BASE_CLS,
          "-mr-1.5 inline-flex min-h-11 shrink-0 items-center gap-1 px-1.5 text-xs font-medium",
          "text-muted-foreground hover:bg-accent hover:text-foreground sm:min-h-7",
        )}
      >
        <span>{common_action_hide()}</span>
        <ChevronDown isAnimated={false} className="size-4 rotate-180" aria-hidden />
      </button>
    </div>
  )
}
