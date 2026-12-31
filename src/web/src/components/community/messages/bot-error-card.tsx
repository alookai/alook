"use client"

import { memo } from "react"
import {
  botErrorActivityHref,
  botErrorEditHref,
  formatBotErrorFixPrompt,
  formatBotErrorTitle,
  type BotErrorEmbed,
} from "@alook/shared"
import * as m from "#paraglide/messages"
import { getLocale } from "#paraglide/runtime"
import { Bot, Check, ChevronRight, CircleAlert, Copy } from "@/components/icons/lucide"
import { IconButton } from "@/components/ui/icon-button"
import { useTransientState } from "@/hooks/use-transient-state"
import { copyTextToClipboard } from "@/lib/clipboard"
import { useUiHandlers } from "@/stores/community"
import { tid } from "@/lib/community/testids"
import { cn } from "@/lib/utils"

export { formatBotErrorTitle }

const BOT_ERROR_TITLE_BY_CODE: Readonly<Record<string, () => string>> = {
  abnormal_exit: m.community_messages_bot_error_title_abnormal_exit,
  runtime_not_available: m.community_messages_bot_error_title_runtime_not_available,
  incompatible_configuration: m.community_messages_bot_error_title_incompatible_configuration,
  handshake_timeout: m.community_messages_bot_error_title_handshake_timeout,
  stall_timeout: m.community_messages_bot_error_title_stall_timeout,
  reset_required: m.community_messages_bot_error_title_reset_required,
  provider_overloaded: m.community_messages_bot_error_title_provider_overloaded,
  server_overloaded: m.community_messages_bot_error_title_provider_overloaded,
  rate_limited: m.community_messages_bot_error_title_rate_limited,
  quota_exhausted: m.community_messages_bot_error_title_quota_exhausted,
  model_not_found: m.community_messages_bot_error_title_model_not_found,
  unsupported_model: m.community_messages_bot_error_title_unsupported_model,
  usage_limit_exceeded: m.community_messages_bot_error_title_quota_exhausted,
  unauthorized: m.community_messages_bot_error_title_unauthorized,
  authentication_required: m.community_messages_bot_error_title_unauthorized,
  prompt_failed: m.community_messages_bot_error_title_prompt_failed,
  native_execution_failed: m.community_messages_bot_error_title_native_execution_failed,
  http_connection_failed: m.community_messages_bot_error_title_http_connection_failed,
  response_too_many_failed_attempts: m.community_messages_bot_error_title_too_many_failed_attempts,
  missing_outcome: m.community_messages_bot_error_title_missing_outcome,
  turn_completed_before_command_acceptance: m.community_messages_bot_error_title_reply_ended,
  duplicate_conflict: m.community_messages_bot_error_title_duplicate_conflict,
  enospc: m.community_messages_bot_error_title_enospc,
  exit: m.community_messages_bot_error_title_exit,
  failed_to_start: m.community_messages_bot_error_title_failed_to_start,
  error: m.community_messages_bot_error_title_request_failed,
}

function localizeBotErrorTitle(code: string): string {
  const lower = code.trim().toLowerCase()
  if (!lower) return m.community_messages_bot_error_title_request_failed()
  const direct = BOT_ERROR_TITLE_BY_CODE[lower]
  if (direct) return direct()
  const dotIdx = lower.lastIndexOf(".")
  if (dotIdx >= 0 && dotIdx < lower.length - 1) {
    const suffix = BOT_ERROR_TITLE_BY_CODE[lower.slice(dotIdx + 1)]
    if (suffix) return suffix()
  }
  const formatted = formatBotErrorTitle(code)
  return formatted === "Request failed" ? m.community_messages_bot_error_title_request_failed() : formatted
}

const COPY_FEEDBACK_MS = 1800

function formatErrorClock(iso: string): { short: string; full: string } {
  const date = new Date(iso)
  if (Number.isNaN(date.getTime())) {
    return { short: iso, full: iso }
  }
  const h = String(date.getHours()).padStart(2, "0")
  const min = String(date.getMinutes()).padStart(2, "0")
  const s = String(date.getSeconds()).padStart(2, "0")
  return {
    short: `${h}:${min}:${s}`,
    full: date.toLocaleString(getLocale()),
  }
}

interface BotErrorCardProps {
  card: BotErrorEmbed
  readOnly?: boolean
  canEdit?: boolean
  onOpenActivity?: (href: string) => void
  onEditBot?: (href: string) => void
  className?: string
}

export function BotErrorCard({
  card,
  readOnly = false,
  canEdit = false,
  onOpenActivity,
  onEditBot,
  className,
}: BotErrorCardProps) {
  const uiHandlers = useUiHandlers()
  const [copied, setCopied] = useTransientState<boolean>(COPY_FEEDBACK_MS)
  const href = botErrorActivityHref(card.botId)
  const editHref = botErrorEditHref(card.botId)
  const showEdit = !readOnly && canEdit
  const title = localizeBotErrorTitle(card.code)
  const time = formatErrorClock(card.occurredAt)
  const showModel = Boolean(card.model)
  const copyLabel = m.community_messages_bot_error_copy_aria()
  const editLabel = m.community_messages_bot_error_edit_aria()

  const handleOpen = () => {
    if (readOnly) return
    if (onOpenActivity) {
      onOpenActivity(href)
      return
    }
    uiHandlers.cancelPendingNavigation?.()
    uiHandlers.navigatePath?.(href)
  }

  const handleEdit = () => {
    if (!showEdit) return
    if (onEditBot) {
      onEditBot(editHref)
      return
    }
    uiHandlers.cancelPendingNavigation?.()
    uiHandlers.navigatePath?.(editHref)
  }

  const handleCopy = async () => {
    if (readOnly) return
    const prompt = formatBotErrorFixPrompt(card)
    try {
      await copyTextToClipboard(prompt)
      setCopied(true)
    } catch {
      // Ignore clipboard permission failures.
    }
  }

  return (
    <div
      data-slot="bot-error-card"
      data-testid={tid.botErrorCard}
      role={readOnly ? "group" : undefined}
      aria-label={readOnly ? title : undefined}
      className={cn(
        "group/bot-error-card relative mt-1 flex w-full max-w-104 flex-col overflow-hidden rounded-xl border border-border/75 bg-card text-left text-card-foreground",
        !readOnly && "transition-colors duration-150 ease-out hover:border-foreground/20 hover:bg-muted/35 dark:hover:bg-accent/35 motion-reduce:transition-none",
        className,
      )}
    >
      {!readOnly && (
        <button
          type="button"
          data-testid={tid.botErrorCardOpen}
          aria-label={m.community_messages_bot_error_open_activity_aria({ title })}
          onClick={handleOpen}
          className="absolute inset-0 z-0 cursor-pointer rounded-xl focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring focus-visible:ring-inset"
        />
      )}

      <div className="pointer-events-none relative z-10 flex w-full flex-col">
        <div className="flex w-full flex-col gap-1.5 px-3.5 py-2.5">
          <div className="flex w-full items-center justify-between gap-2">
            <div className="flex min-w-0 items-center gap-2">
              <span
                aria-hidden="true"
                className="grid size-5 shrink-0 place-items-center rounded-md bg-destructive/10 text-destructive"
              >
                <CircleAlert className="size-3" strokeWidth={2} />
              </span>
              <span className="truncate text-sm font-medium leading-snug tracking-tight text-foreground">
                {title}
              </span>
            </div>

            {!readOnly && (
              <div className="inline-flex shrink-0 items-center gap-0.5 text-muted-foreground">
                <div
                  data-slot="button-group"
                  className="pointer-events-auto relative z-20 inline-flex items-center gap-0.5"
                >
                  {showEdit && (
                    <IconButton
                      type="button"
                      variant="ghost"
                      size="icon-xs"
                      data-testid={tid.botErrorCardEdit}
                      tooltip={editLabel}
                      aria-label={editLabel}
                      onClick={(event) => {
                        event.stopPropagation()
                        handleEdit()
                      }}
                      className="size-6 rounded-md text-muted-foreground/75 hover:bg-accent hover:text-foreground"
                    >
                      <Bot aria-hidden="true" className="size-3" />
                    </IconButton>
                  )}
                  <IconButton
                    type="button"
                    variant="ghost"
                    size="icon-xs"
                    data-testid={tid.botErrorCardCopy}
                    data-copied={copied ? "true" : undefined}
                    tooltip={copied ? m.common_state_copied() : copyLabel}
                    aria-label={copyLabel}
                    onClick={(event) => {
                      event.stopPropagation()
                      void handleCopy()
                    }}
                    className="size-6 rounded-md text-muted-foreground/75 hover:bg-accent hover:text-foreground"
                  >
                    {copied ? (
                      <Check aria-hidden="true" className="size-3 text-primary" />
                    ) : (
                      <Copy aria-hidden="true" className="size-3" />
                    )}
                  </IconButton>
                </div>
                <ChevronRight
                  aria-hidden="true"
                  className="size-3.5 text-muted-foreground/45 transition-transform duration-150 group-hover/bot-error-card:translate-x-0.5 group-hover/bot-error-card:text-muted-foreground motion-reduce:transition-none motion-reduce:group-hover/bot-error-card:translate-x-0"
                />
              </div>
            )}
          </div>

          {card.message && (
            <div className="line-clamp-2 text-xs leading-relaxed text-muted-foreground wrap-anywhere">
              {card.message}
            </div>
          )}
        </div>

        <div className="flex w-full items-center justify-between gap-x-3 gap-y-1 bg-muted/25 px-3.5 py-1.5 text-xs leading-snug text-muted-foreground dark:bg-muted/15">
          <div className="flex min-w-0 flex-wrap items-center gap-x-2.5 gap-y-0.5">
            {showModel ? (
              <span className="max-w-full truncate font-mono">{card.model}</span>
            ) : !readOnly ? (
              <span>{m.community_messages_bot_error_view_activity()}</span>
            ) : null}
          </div>
          <time
            dateTime={card.occurredAt}
            title={time.full}
            className="shrink-0 font-mono tabular-nums"
          >
            {time.short}
          </time>
        </div>
      </div>
    </div>
  )
}

function foldGutterClassName(avatarSize: number): string {
  return avatarSize === 32 ? "h-6 w-8 shrink-0" : "h-6 w-10 shrink-0"
}

function foldGutterStyle(avatarSize: number): { width: number } | undefined {
  return avatarSize !== 40 && avatarSize !== 32 ? { width: avatarSize } : undefined
}

export const BotErrorFoldRow = memo(function BotErrorFoldRow({
  count,
  expanded,
  collapseAll = false,
  dateRangeLabel,
  avatarSize = 40,
  groupId,
  memberIds,
  onToggle,
  onToggleGroup,
}: {
  count: number
  expanded: boolean
  collapseAll?: boolean
  dateRangeLabel?: string
  avatarSize?: number
  groupId?: string
  memberIds?: readonly string[]
  onToggle?: () => void
  onToggleGroup?: (groupId: string, memberIds?: readonly string[]) => void
}) {
  const label = expanded
    ? collapseAll
      ? (count === 1
        ? m.community_messages_bot_error_fold_hide_one()
        : m.community_messages_bot_error_fold_hide_many({ count: String(count) }))
      : (count === 1
        ? m.community_messages_bot_error_fold_hide_earlier_one()
        : m.community_messages_bot_error_fold_hide_earlier_many({ count: String(count) }))
    : collapseAll
      ? (count === 1
        ? m.community_messages_bot_error_fold_show_one()
        : m.community_messages_bot_error_fold_show_many({ count: String(count) }))
      : (count === 1
        ? m.community_messages_bot_error_fold_show_earlier_one()
        : m.community_messages_bot_error_fold_show_earlier_many({ count: String(count) }))

  return (
    <div
      data-slot="bot-error-fold"
      data-bot-error-fold={expanded ? "expanded" : "collapsed"}
      className="flex h-6 min-w-0 items-center gap-2 text-xs text-muted-foreground"
    >
      <span
        aria-hidden="true"
        className={foldGutterClassName(avatarSize)}
        style={foldGutterStyle(avatarSize)}
      />
      <button
        type="button"
        data-testid={tid.botErrorFold}
        onClick={() => {
          if (onToggleGroup && groupId !== undefined) onToggleGroup(groupId, memberIds)
          else onToggle?.()
        }}
        aria-expanded={expanded}
        className="inline-flex h-6 max-w-full cursor-pointer items-center gap-1.5 rounded-full border border-border/70 bg-muted/40 px-2.5 text-left text-xs leading-none text-muted-foreground transition-colors duration-150 hover:border-foreground/20 hover:bg-muted/75 hover:text-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
      >
        <ChevronRight
          aria-hidden="true"
          className={cn(
            "size-3 shrink-0 text-muted-foreground/75 transition-transform duration-150 motion-reduce:transition-none",
            expanded && "rotate-90",
          )}
        />
        {!expanded && (
          <span
            aria-hidden="true"
            className="size-1.5 shrink-0 rounded-full bg-destructive/75"
          />
        )}
        <span className="truncate font-medium">{label}</span>
        {!expanded && dateRangeLabel && (
          <>
            <span aria-hidden="true" className="shrink-0 opacity-45">·</span>
            <span className="truncate font-normal">{dateRangeLabel}</span>
          </>
        )}
      </button>
    </div>
  )
})
