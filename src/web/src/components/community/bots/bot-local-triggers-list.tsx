"use client"

import type { ReactNode } from "react"
import type { LocalTriggerSummary } from "@alook/shared"
import { useAtom, useCreateAtom } from "@tanstack/react-store"
import * as m from "#paraglide/messages"
import {
  Activity,
  ChevronRight,
  CircleAlert,
  Database,
  FileText,
  Folder,
  Globe,
  MoreHorizontal,
  Play,
  Trash2,
} from "@/components/icons/lucide"
import { Button } from "@/components/ui/button"
import { ConfirmDialog } from "@/components/ui/confirm-dialog"
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuTrigger,
} from "@/components/ui/dropdown-menu"
import { SURFACE_TONAL_CLASS } from "@/components/ui/surface"
import { Switch } from "@/components/ui/switch"
import { Tooltip, TooltipContent, TooltipTrigger } from "@/components/ui/tooltip"
import { useHoverCapable } from "@/hooks/use-hover-capable"
import { formatRelativeTime } from "@/lib/community/format-time"
import { cn } from "@/lib/utils"

function buildStarterPresets() {
  return [
    {
      id: "watch-folder",
      title: m.community_bots_local_triggers_preset_folder_title(),
      description: m.community_bots_local_triggers_preset_folder_desc(),
      icon: Folder,
      prompt:
        "Help me set up a local trigger on my computer to watch a folder and wake you up "
        + "when files are added or changed. First ask me which folder and what changes matter.",
    },
    {
      id: "check-file-log",
      title: m.community_bots_local_triggers_preset_file_title(),
      description: m.community_bots_local_triggers_preset_file_desc(),
      icon: FileText,
      prompt:
        "Help me set up a local trigger on my computer to check a local file or log on a schedule "
        + "and wake you up when something needs attention. First ask me which file to watch.",
    },
    {
      id: "monitor-database",
      title: m.community_bots_local_triggers_preset_db_title(),
      description: m.community_bots_local_triggers_preset_db_desc(),
      icon: Database,
      prompt:
        "Help me set up a local trigger on my computer to check a local database on a schedule "
        + "and wake you up when a condition matches. First ask me what to check.",
    },
    {
      id: "poll-custom-api",
      title: m.community_bots_local_triggers_preset_tool_title(),
      description: m.community_bots_local_triggers_preset_tool_desc(),
      icon: Globe,
      prompt:
        "Help me set up a local trigger on my computer to poll a custom tool or API on a schedule "
        + "and wake you up when something changes. First ask me what endpoint or command to check.",
    },
  ] as const
}

export function formatLocalTriggerInterval(intervalSec: number): string {
  if (intervalSec < 60) return m.community_bots_local_triggers_every_sec({ count: String(intervalSec) })
  if (intervalSec === 60) return m.community_bots_local_triggers_every_minute()
  if (intervalSec < 3600) {
    return m.community_bots_local_triggers_every_min({ count: String(Math.round(intervalSec / 60)) })
  }
  if (intervalSec === 3600) return m.community_bots_local_triggers_every_hour()
  if (intervalSec < 86_400) {
    return m.community_bots_local_triggers_every_hours({ count: String(Math.round(intervalSec / 3600)) })
  }
  if (intervalSec === 86_400) return m.community_bots_local_triggers_every_day()
  return m.community_bots_local_triggers_every_days({ count: String(Math.round(intervalSec / 86_400)) })
}

function formatNextRunLabel(nextRunAt: string | null): string | null {
  if (!nextRunAt) return null
  const ms = Date.parse(nextRunAt)
  if (!Number.isFinite(ms)) return null
  const diffMs = ms - Date.now()
  if (diffMs <= 0) return m.community_bots_local_triggers_due_now()
  const mins = Math.ceil(diffMs / 60_000)
  if (mins <= 1) return m.community_bots_local_triggers_next_soon()
  if (mins < 60) return m.community_bots_local_triggers_next_mins({ count: String(mins) })
  const hours = Math.round(mins / 60)
  if (hours < 24) return m.community_bots_local_triggers_next_hours({ count: String(hours) })
  const days = Math.round(hours / 24)
  return m.community_bots_local_triggers_next_days({ count: String(days) })
}

function resolveTriggerStatus(trigger: LocalTriggerSummary): {
  label: string
  dotClass: string
  textClass: string
  pulsing?: boolean
} {
  if (trigger.inFlight) {
    return {
      label: m.community_bots_local_triggers_status_checking(),
      dotClass: "bg-primary",
      textClass: "text-primary",
      pulsing: true,
    }
  }
  if (trigger.lastStatus === "paused_failures" && !trigger.running) {
    return {
      label: m.community_bots_local_triggers_status_paused_errors(),
      dotClass: "bg-warning",
      textClass: "text-warning",
    }
  }
  if (trigger.running || trigger.enabled) {
    return {
      label: m.community_bots_tasks_running(),
      dotClass: "bg-approval-pass",
      textClass: "text-muted-foreground",
    }
  }
  return {
    label: m.community_bots_local_triggers_status_paused(),
    dotClass: "bg-muted-foreground/45",
    textClass: "text-muted-foreground",
  }
}

function formatLastActivity(trigger: LocalTriggerSummary): string {
  if (trigger.lastFiredAt) {
    return m.community_bots_local_triggers_last_woke({ time: formatRelativeTime(trigger.lastFiredAt) })
  }
  if (trigger.lastRunAt) {
    return m.community_bots_local_triggers_checked_ago({ time: formatRelativeTime(trigger.lastRunAt) })
  }
  return m.community_bots_local_triggers_not_checked()
}

function BotLocalTriggersStarterPresets({
  botName,
  disabled = false,
  onSelectPreset,
}: {
  botName: string
  disabled?: boolean
  onSelectPreset?: (prompt: string) => void
}) {
  const presets = buildStarterPresets()
  return (
    <div data-slot="local-triggers-starter-presets" className="flex flex-col gap-4">
      <div className={`flex items-start gap-3 ${SURFACE_TONAL_CLASS} p-4`}>
        <span className="grid size-9 shrink-0 place-items-center rounded-full bg-muted text-muted-foreground">
          <Activity aria-hidden="true" className="size-4" />
        </span>
        <div className="min-w-0 flex-1 space-y-1">
          <p className="text-sm font-medium text-foreground">
            {m.community_bots_local_triggers_empty_title()}
          </p>
          <p className="text-xs leading-relaxed text-muted-foreground">
            {m.community_bots_local_triggers_empty_desc({ botName })}
          </p>
        </div>
      </div>

      <div className="grid grid-cols-1 gap-2 sm:grid-cols-2">
        {presets.map((preset) => {
          const Icon = preset.icon
          return (
            <Button
              key={preset.id}
              type="button"
              variant="ghost"
              disabled={disabled || !onSelectPreset}
              data-testid={`local-trigger-preset-${preset.id}`}
              onClick={() => onSelectPreset?.(preset.prompt)}
              className="h-auto min-h-11 w-full items-start justify-start gap-3 rounded-xl bg-muted/25 p-3 text-left font-normal whitespace-normal hover:bg-accent/50"
            >
              <span className="mt-0.5 grid size-7 shrink-0 place-items-center rounded-md bg-muted text-muted-foreground">
                <Icon aria-hidden="true" className="size-3.5" />
              </span>
              <span className="min-w-0 flex-1">
                <span className="block text-sm font-medium text-foreground">{preset.title}</span>
                <span className="mt-0.5 block text-xs leading-relaxed text-muted-foreground">
                  {preset.description}
                </span>
              </span>
              <ChevronRight aria-hidden="true" className="mt-1 size-4 shrink-0 text-muted-foreground" />
            </Button>
          )
        })}
      </div>
    </div>
  )
}

export function BotLocalTriggersList({
  botName,
  triggers,
  pending,
  unavailable,
  machineOffline = false,
  reconnectAction,
  onStartPreset,
  startingPreset = false,
  error,
  onSetEnabled,
  onRunNow,
  onDelete,
}: {
  botName: string
  triggers: readonly LocalTriggerSummary[]
  pending: boolean
  unavailable?: string
  machineOffline?: boolean
  reconnectAction?: ReactNode
  onStartPreset?: (prompt: string) => void
  startingPreset?: boolean
  error?: string
  onSetEnabled: (id: string, enabled: boolean) => void
  onRunNow?: (id: string) => void
  onDelete: (id: string) => Promise<boolean>
}) {
  const [deletingId, setDeletingId] = useAtom(useCreateAtom<string | null>(null))
  const hoverCapable = useHoverCapable()
  const deleting = triggers.find((item) => item.id === deletingId)
  const disabled = pending || Boolean(unavailable)

  return (
    <div className="flex flex-col gap-4" data-testid="local-triggers-list" aria-busy={pending}>
      {unavailable ? (
        <div
          role="status"
          className="flex flex-wrap items-center justify-between gap-3 rounded-xl bg-muted/40 px-4 py-3 text-sm text-muted-foreground"
        >
          <span>{unavailable}</span>
          {reconnectAction}
        </div>
      ) : null}
      {error ? <p role="alert" className="text-sm text-destructive">{error}</p> : null}

      {triggers.length === 0 ? (
        machineOffline ? null : (
          <BotLocalTriggersStarterPresets
            botName={botName}
            disabled={disabled || startingPreset}
            onSelectPreset={onStartPreset}
          />
        )
      ) : (
        <ul className="flex flex-col gap-4" aria-label={m.community_bots_local_triggers_heading()}>
          {triggers.map((trigger) => {
            const active = trigger.running || trigger.enabled
            const status = resolveTriggerStatus(trigger)
            const bodyCopy = trigger.description?.trim() || trigger.lastSummary?.trim() || null
            const showError =
              Boolean(trigger.lastError)
              && (trigger.lastStatus === "error"
                || trigger.lastStatus === "timeout"
                || trigger.lastStatus === "paused_failures")
            const nextRun = active && !trigger.inFlight ? formatNextRunLabel(trigger.nextRunAt) : null
            const metaParts = [
              formatLocalTriggerInterval(trigger.intervalSec),
              nextRun,
              formatLastActivity(trigger),
            ].filter((part): part is string => Boolean(part))

            return (
              <li
                key={trigger.id}
                data-testid={`local-trigger-row-${trigger.id}`}
                data-slot="local-trigger-card"
                className={cn(
                  "flex min-w-0 flex-col rounded-xl px-4 py-3.5 transition-colors",
                  active
                    ? "bg-card shadow-xs ring-1 ring-foreground/10 dark:ring-white/10"
                    : "bg-muted/30 ring-1 ring-foreground/6 dark:bg-white/3 dark:ring-white/8",
                )}
              >
                <div className="flex min-w-0 items-start justify-between gap-3">
                  <div className="flex min-w-0 flex-1 flex-col gap-1">
                    <div className="flex flex-wrap items-center gap-x-2 gap-y-0.5">
                      <h4
                        data-slot="local-trigger-title"
                        className={cn(
                          "wrap-break-word text-sm font-semibold leading-snug",
                          active ? "text-foreground" : "text-muted-foreground",
                        )}
                      >
                        {trigger.name}
                      </h4>
                      <span
                        className={cn(
                          "inline-flex items-center gap-1.5 text-xs font-medium",
                          status.textClass,
                        )}
                      >
                        <span
                          aria-hidden="true"
                          className={cn(
                            "size-1.5 shrink-0 rounded-full",
                            status.dotClass,
                            status.pulsing && "animate-pulse motion-reduce:animate-none",
                          )}
                        />
                        {status.label}
                      </span>
                    </div>

                    {bodyCopy ? (
                      <p
                        id={`local-trigger-description-${trigger.id}`}
                        data-slot="local-trigger-body"
                        className="max-w-prose wrap-break-word text-sm leading-relaxed text-muted-foreground"
                      >
                        {bodyCopy}
                      </p>
                    ) : null}
                  </div>

                  <div className="-my-1.5 -mr-1.5 flex shrink-0 items-center gap-0.5">
                    <div className="flex size-11 items-center justify-center">
                      <Switch
                        checked={active}
                        disabled={disabled}
                        onCheckedChange={(enabled) => onSetEnabled(trigger.id, enabled)}
                        aria-label={m.community_bots_local_triggers_switch_label({ name: trigger.name })}
                        aria-describedby={bodyCopy ? `local-trigger-description-${trigger.id}` : undefined}
                        data-testid={`local-trigger-${trigger.id}-switch`}
                      />
                    </div>

                    <DropdownMenu>
                      {(() => {
                        const triggerButton = (
                          <Button
                            variant="ghost"
                            size="icon"
                            className="size-11 sm:size-9"
                            disabled={disabled}
                            aria-label={m.community_bots_local_triggers_actions_for({ name: trigger.name })}
                            data-testid={`local-trigger-${trigger.id}-menu`}
                          />
                        )
                        if (!hoverCapable) {
                          return (
                            <DropdownMenuTrigger render={triggerButton}>
                              <MoreHorizontal className="size-4" />
                            </DropdownMenuTrigger>
                          )
                        }
                        return (
                          <Tooltip>
                            <DropdownMenuTrigger render={<TooltipTrigger render={triggerButton} />}>
                              <MoreHorizontal className="size-4" />
                            </DropdownMenuTrigger>
                            <TooltipContent>
                              {m.community_bots_local_triggers_actions_tooltip()}
                            </TooltipContent>
                          </Tooltip>
                        )
                      })()}
                      <DropdownMenuContent align="end">
                        {onRunNow ? (
                          <DropdownMenuItem
                            className="whitespace-nowrap"
                            disabled={trigger.inFlight}
                            onClick={() => onRunNow(trigger.id)}
                          >
                            <Play className="size-4" />
                            {m.community_bots_local_triggers_run_now()}
                          </DropdownMenuItem>
                        ) : null}
                        <DropdownMenuItem
                          variant="destructive"
                          className="whitespace-nowrap"
                          onClick={() => setDeletingId(trigger.id)}
                        >
                          <Trash2 className="size-4" />
                          {m.community_bots_local_triggers_delete_action()}
                        </DropdownMenuItem>
                      </DropdownMenuContent>
                    </DropdownMenu>
                  </div>
                </div>

                {showError && trigger.lastError ? (
                  <div
                    role="status"
                    data-slot="local-trigger-error"
                    className="mt-2.5 flex items-start gap-2 rounded-lg bg-destructive/8 px-3 py-2 text-xs leading-relaxed text-destructive dark:bg-destructive/15"
                  >
                    <CircleAlert aria-hidden="true" className="mt-0.5 size-3.5 shrink-0" />
                    <span className="min-w-0 wrap-break-word">{trigger.lastError}</span>
                  </div>
                ) : null}

                <div
                  data-slot="local-trigger-meta"
                  className="mt-2.5 flex flex-wrap items-center gap-x-1.5 gap-y-0.5 text-xs tabular-nums text-muted-foreground"
                >
                  {metaParts.map((part, idx) => (
                    <span key={part} className="inline-flex items-center gap-1.5">
                      <span>{part}</span>
                      {idx < metaParts.length - 1 ? <span aria-hidden="true">·</span> : null}
                    </span>
                  ))}
                </div>
              </li>
            )
          })}
        </ul>
      )}

      <ConfirmDialog
        alert
        open={Boolean(deleting)}
        onOpenChange={(open) => {
          if (!open && !pending) setDeletingId(null)
        }}
        title={m.community_bots_local_triggers_delete_title({ name: deleting?.name ?? "" })}
        description={m.community_bots_local_triggers_delete_desc({ botName })}
        error={error}
        status={unavailable}
        confirmLabel={m.community_bots_local_triggers_delete_confirm()}
        loadingLabel={m.community_bots_local_triggers_delete_loading()}
        loading={pending}
        confirmDisabled={disabled}
        onConfirm={() => {
          void (async () => {
            if (deleting && (await onDelete(deleting.id))) setDeletingId(null)
          })()
        }}
      />
    </div>
  )
}
