"use client"

import type { ReactNode } from "react"
import type { LocalTriggerSummary } from "@alook/shared"
import { useAtom, useCreateAtom } from "@tanstack/react-store"
import * as m from "#paraglide/messages"
import { Activity, CircleAlert, MoreHorizontal, Play, Trash2 } from "@/components/icons/lucide"
import { Button } from "@/components/ui/button"
import { ConfirmDialog } from "@/components/ui/confirm-dialog"
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuTrigger,
} from "@/components/ui/dropdown-menu"
import { Switch } from "@/components/ui/switch"
import { Tooltip, TooltipContent, TooltipTrigger } from "@/components/ui/tooltip"
import { useRelativeClock } from "@/hooks/community/use-relative-clock"
import { useHoverCapable } from "@/hooks/use-hover-capable"
import { cn } from "@/lib/utils"
import {
  buildLocalTriggerStarterPresets,
  formatLastActivity,
  formatLocalTriggerInterval,
  formatNextRunLabel,
  resolveTriggerStatus,
} from "./bot-local-triggers-format"
import { PrivacyStarterPresets } from "./bot-pii-starter-presets"
import { PrivacyStatusBanner } from "./bot-privacy-panel-shell"

function TriggerRowMenu({
  trigger,
  disabled,
  runNowDisabled = false,
  hoverCapable,
  onRunNow,
  onRequestDelete,
}: {
  trigger: LocalTriggerSummary
  disabled: boolean
  runNowDisabled?: boolean
  hoverCapable: boolean
  onRunNow?: (id: string) => void
  onRequestDelete: (id: string) => void
}) {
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
  return (
    <DropdownMenu>
      {hoverCapable ? (
        <Tooltip>
          <DropdownMenuTrigger render={<TooltipTrigger render={triggerButton} />}>
            <MoreHorizontal className="size-4" />
          </DropdownMenuTrigger>
          <TooltipContent>{m.community_bots_local_triggers_actions_tooltip()}</TooltipContent>
        </Tooltip>
      ) : (
        <DropdownMenuTrigger render={triggerButton}><MoreHorizontal className="size-4" /></DropdownMenuTrigger>
      )}
      <DropdownMenuContent align="end">
        {onRunNow ? (
          <DropdownMenuItem
            className="whitespace-nowrap"
            disabled={trigger.inFlight || runNowDisabled}
            onClick={() => onRunNow(trigger.id)}
          >
            <Play className="size-4" />
            {m.community_bots_local_triggers_run_now()}
          </DropdownMenuItem>
        ) : null}
        <DropdownMenuItem
          variant="destructive"
          className="whitespace-nowrap"
          onClick={() => onRequestDelete(trigger.id)}
        >
          <Trash2 className="size-4" />
          {m.community_bots_local_triggers_delete_action()}
        </DropdownMenuItem>
      </DropdownMenuContent>
    </DropdownMenu>
  )
}

const ERROR_STATUSES = new Set<LocalTriggerSummary["lastStatus"]>(["error", "timeout", "paused_failures"])

export function BotLocalTriggersList({
  botName,
  triggers,
  pending,
  botInactive = false,
  unavailable,
  machineOffline = false,
  reconnectAction,
  error,
  onStartPreset,
  startingPreset = false,
  onSetEnabled,
  onRunNow,
  onDelete,
}: {
  botName: string
  triggers: readonly LocalTriggerSummary[]
  pending: boolean
  botInactive?: boolean
  unavailable?: string
  machineOffline?: boolean
  reconnectAction?: ReactNode
  error?: string
  onStartPreset?: (prompt: string) => void
  startingPreset?: boolean
  onSetEnabled: (id: string, enabled: boolean) => void
  onRunNow?: (id: string) => void
  onDelete: (id: string) => Promise<boolean>
}) {
  const [deletingId, setDeletingId] = useAtom(useCreateAtom<string | null>(null))
  const nowMs = useRelativeClock(triggers.length > 0)
  const hoverCapable = useHoverCapable()
  const deleting = triggers.find((item) => item.id === deletingId)
  const disabled = pending || Boolean(unavailable)

  return (
    <div className="flex flex-col gap-4" data-testid="local-triggers-list" aria-busy={pending}>
      {unavailable ? <PrivacyStatusBanner message={unavailable} action={reconnectAction} /> : null}
      {botInactive && !unavailable ? (
        <PrivacyStatusBanner message={m.community_bots_local_triggers_error_bot_inactive()} />
      ) : null}
      {error ? <p role="alert" className="text-sm text-destructive">{error}</p> : null}

      {triggers.length === 0 ? (
        machineOffline ? null : (
          <PrivacyStarterPresets
            slot="local-triggers-starter-presets"
            icon={Activity}
            title={m.community_bots_local_triggers_empty_title()}
            description={m.community_bots_local_triggers_empty_desc({ botName })}
            presets={buildLocalTriggerStarterPresets()}
            testIdPrefix="local-trigger-preset"
            disabled={disabled || startingPreset}
            onSelectPreset={onStartPreset}
          />
        )
      ) : (
        <ul className="flex flex-col gap-4" aria-label={m.community_bots_local_triggers_heading()}>
          {triggers.map((trigger) => {
            const liveActive = !botInactive && (trigger.running || trigger.enabled)
            const switchChecked = botInactive ? trigger.enabled : liveActive
            const status = resolveTriggerStatus(trigger, { botInactive })
            const bodyCopy = trigger.description?.trim() || trigger.lastSummary?.trim() || null
            const showError = Boolean(trigger.lastError) && ERROR_STATUSES.has(trigger.lastStatus)
            const nextRun = liveActive && !trigger.inFlight ? formatNextRunLabel(trigger.nextRunAt, nowMs) : null
            const metaParts = [
              formatLocalTriggerInterval(trigger.intervalSec),
              nextRun,
              formatLastActivity(trigger, nowMs),
            ].filter((part): part is string => Boolean(part))
            const cardTone = liveActive ? "bg-card shadow-xs ring-1 ring-border" : "bg-muted/30 ring-1 ring-border/50"

            return (
              <li
                key={trigger.id}
                data-testid={`local-trigger-row-${trigger.id}`}
                data-slot="local-trigger-card"
                className={cn("flex min-w-0 flex-col rounded-xl px-4 py-3.5 transition-colors", cardTone)}
              >
                <div className="flex min-w-0 items-start justify-between gap-3">
                  <div className="flex min-w-0 flex-1 flex-col gap-1">
                    <div className="flex flex-wrap items-center gap-x-2 gap-y-0.5">
                      <h4
                        data-slot="local-trigger-title"
                        className={cn(
                          "wrap-break-word text-sm font-semibold leading-snug",
                          liveActive ? "text-foreground" : "text-muted-foreground",
                        )}
                      >
                        {trigger.name}
                      </h4>
                      <span className={cn("inline-flex items-center gap-1.5 text-xs font-medium", status.textClass)}>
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
                        checked={switchChecked}
                        disabled={disabled || (botInactive && !switchChecked)}
                        onCheckedChange={(enabled) => onSetEnabled(trigger.id, enabled)}
                        aria-label={m.community_bots_local_triggers_switch_label({ name: trigger.name })}
                        aria-describedby={bodyCopy ? `local-trigger-description-${trigger.id}` : undefined}
                        data-testid={`local-trigger-${trigger.id}-switch`}
                      />
                    </div>
                    <TriggerRowMenu
                      trigger={trigger}
                      disabled={disabled}
                      runNowDisabled={botInactive}
                      hoverCapable={hoverCapable}
                      onRunNow={onRunNow}
                      onRequestDelete={setDeletingId}
                    />
                  </div>
                </div>

                {showError && trigger.lastError ? (
                  <div
                    role="status"
                    data-slot="local-trigger-error"
                    className={cn(
                      "mt-2.5 flex items-start gap-2 rounded-lg bg-destructive/10 px-3 py-2",
                      "text-xs leading-relaxed text-destructive",
                    )}
                  >
                    <CircleAlert aria-hidden="true" className="mt-0.5 size-3.5 shrink-0" />
                    <span className="min-w-0 wrap-break-word">{trigger.lastError}</span>
                  </div>
                ) : null}

                <div
                  data-slot="local-trigger-meta"
                  className={cn(
                    "mt-2.5 flex flex-wrap items-center gap-x-1.5 gap-y-0.5",
                    "text-xs tabular-nums text-muted-foreground",
                  )}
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
        onOpenChange={(open) => { if (!open && !pending) setDeletingId(null) }}
        title={m.community_bots_local_triggers_delete_title({ name: deleting?.name ?? "" })}
        description={m.community_bots_local_triggers_delete_desc({ botName })}
        error={error}
        status={unavailable}
        confirmLabel={m.community_bots_local_triggers_delete_confirm()}
        loadingLabel={m.community_bots_local_triggers_delete_loading()}
        confirmDisabled={disabled}
        loading={pending}
        onConfirm={async () => {
          if (!deleting) return
          if (await onDelete(deleting.id)) setDeletingId(null)
        }}
      />
    </div>
  )
}
