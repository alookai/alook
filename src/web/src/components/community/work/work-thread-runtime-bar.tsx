"use client"

import { memo, useMemo } from "react"
import {
  isPresenceOnline,
  type WorkSessionPhase,
  type WorkSessionUsage,
  type WorkThreadSummary,
} from "@alook/shared"
import { ChevronDown, CircleHelp, Monitor, Square } from "@/components/icons/lucide"
import { ProviderLogo } from "@/components/brand/provider-logo"
import { Button } from "@/components/ui/button"
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuGroup,
  DropdownMenuItem,
  DropdownMenuLabel,
  DropdownMenuRadioGroup,
  DropdownMenuRadioItem,
  DropdownMenuSeparator,
  DropdownMenuTrigger,
} from "@/components/ui/dropdown-menu"
import { Tooltip, TooltipContent, TooltipTrigger } from "@/components/ui/tooltip"
import type { MachineSummary } from "@/hooks/community/use-machines"
import { useRuntimeModels } from "@/hooks/community/use-runtime-models"
import { normalizeRuntimes } from "@/lib/community/bots/machines"
import { runtimeLabel } from "@/lib/community/bots/runtime-label"
import { isWorkThreadActiveStatus } from "@/lib/community/ws/work-events"
import {
  useWorkLiveTurnId,
  useWorkLiveTurnSessionPhase,
  useWorkLiveTurnUsage,
} from "@/stores/community/work-stream"
import { cn } from "@/lib/utils"
import {
  formatWorkSessionPhase,
  formatWorkUsageSummary,
  WorkMachineLabel,
} from "./work-running-bars"

export type WorkActiveSendMode = "steer" | "queue"

export const WorkThreadRuntimeBar = memo(function WorkThreadRuntimeBar({
  thread,
  machines,
  stopping = false,
  activeSendMode = "steer",
  sessionPhase,
  usage,
  onChangeSendMode,
  onUpdateThread,
  onStop,
}: {
  thread: WorkThreadSummary
  machines: readonly MachineSummary[]
  stopping?: boolean
  activeSendMode?: WorkActiveSendMode
  sessionPhase?: WorkSessionPhase
  usage?: WorkSessionUsage | null
  onChangeSendMode?: (mode: WorkActiveSendMode) => void
  onUpdateThread: (patch: { runtime?: string; model?: string | null; effort?: string | null }) => void
  onStop: () => void
}) {
  const isActive = isWorkThreadActiveStatus(thread.status)
  const isWaitingInput = thread.status === "waiting_input"
  const liveTurnId = useWorkLiveTurnId(thread.channelId)
  const liveSessionPhase = useWorkLiveTurnSessionPhase(thread.channelId)
  const liveUsage = useWorkLiveTurnUsage(thread.channelId)
  const liveMatchesThread = Boolean(liveTurnId && (!thread.activeTurnId || liveTurnId === thread.activeTurnId))
  const activeMachine = useMemo(() => (thread.machineId ? machines.find((m) => m.id === thread.machineId) : undefined), [machines, thread.machineId])
  const machineOnline = activeMachine ? isPresenceOnline(activeMachine.status) : true
  const runtimeOptions = useMemo(() => normalizeRuntimes(activeMachine, thread.runtime), [activeMachine, thread.runtime])
  const activeRuntimeOption = runtimeOptions.find((r) => r.id === thread.runtime)
  const discovered = useRuntimeModels(activeMachine?.id ?? "", thread.runtime)
  const models = useMemo(() => activeRuntimeOption?.reasoning?.models ?? [], [activeRuntimeOption?.reasoning?.models])
  const selectedModel = useMemo(
    () => models.find((m) => m.id === thread.model) ?? models.find((m) => m.id === activeRuntimeOption?.reasoning?.defaultModelId) ?? null,
    [activeRuntimeOption?.reasoning?.defaultModelId, models, thread.model],
  )
  const effortOptions = useMemo(() => {
    const supported = selectedModel?.supportedReasoningEfforts
    return supported && supported.length > 0 ? supported.map((i) => i.value) : ["low", "medium", "high"]
  }, [selectedModel])
  const displayModel = selectedModel?.displayName ?? thread.model ?? "default"
  const displayEffort = thread.effort ?? (effortOptions.includes("medium") ? "medium" : effortOptions[0] ?? "medium")
  const effectivePhase = sessionPhase ?? (liveMatchesThread ? liveSessionPhase : undefined) ?? thread.sessionPhase
  const showPhasePill =
    isActive && (isWaitingInput || effectivePhase === "starting" || effectivePhase === "compacting")
  const effectiveUsage = usage !== undefined ? usage : ((liveMatchesThread ? liveUsage : null) ?? thread.lastUsage ?? null)
  const usageSummary = useMemo(
    () => (effectiveUsage ? formatWorkUsageSummary(effectiveUsage) : null),
    [effectiveUsage],
  )
  const effectiveSendMode: WorkActiveSendMode = machineOnline ? activeSendMode : "queue"

  return (
    <div data-slot="work-thread-runtime-bar" className="flex flex-wrap items-center justify-between gap-x-2 gap-y-1.5 pl-(--community-composer-inline-start) pr-(--community-composer-inline-end) pt-1.5 pb-1.5 sm:flex-nowrap">
      <div className="flex min-w-0 flex-1 items-center gap-1.5">
        <DropdownMenu onOpenChange={(open) => { if (activeMachine?.id) discovered.onOpenChange(open) }}>
          <DropdownMenuTrigger
            disabled={isActive}
            data-testid="work-runtime-trigger"
            className={cn(
              "inline-flex h-8 min-w-0 items-center gap-1.5 rounded-full border border-border/70 bg-card/80 px-2.5 text-xs font-medium text-foreground transition-colors hover:bg-accent/70 disabled:opacity-60 sm:h-7",
              isActive ? "max-w-28 sm:max-w-none" : "max-w-40 sm:max-w-none",
            )}
          >
            <ProviderLogo provider={thread.runtime} className="size-3.5 shrink-0" />
            <span className="truncate">{runtimeLabel(thread.runtime)}</span>
            <span className="hidden text-muted-foreground/60 sm:inline">·</span>
            <span className="hidden max-w-28 truncate font-mono text-xs text-muted-foreground sm:inline">{displayModel}</span>
            <ChevronDown className="size-3 shrink-0 text-muted-foreground" />
          </DropdownMenuTrigger>
          <DropdownMenuContent align="start" side="top" sideOffset={6} className="w-60">
            <DropdownMenuGroup>
              <DropdownMenuLabel className="text-xs text-muted-foreground">Runtime</DropdownMenuLabel>
              <DropdownMenuRadioGroup value={thread.runtime} onValueChange={(next) => { if (next && next !== thread.runtime) onUpdateThread({ runtime: next, model: null, effort: null }) }}>
                {(runtimeOptions.length > 0 ? runtimeOptions : [{ id: thread.runtime, unhealthy: false }]).map((opt) => (
                  <DropdownMenuRadioItem key={opt.id} value={opt.id} disabled={opt.unhealthy}>
                    <ProviderLogo provider={opt.id} className="size-3.5 shrink-0" />
                    <span className="truncate">{runtimeLabel(opt.id)}</span>
                  </DropdownMenuRadioItem>
                ))}
              </DropdownMenuRadioGroup>
            </DropdownMenuGroup>
            {models.length > 0 ? (
              <>
                <DropdownMenuSeparator />
                <DropdownMenuGroup>
                  <DropdownMenuLabel className="text-xs text-muted-foreground">Model</DropdownMenuLabel>
                  <DropdownMenuRadioGroup value={thread.model ?? "__default__"} onValueChange={(v) => onUpdateThread({ model: v === "__default__" ? null : v })}>
                    <DropdownMenuRadioItem value="__default__"><span>Default</span></DropdownMenuRadioItem>
                    {models.map((m) => (
                      <DropdownMenuRadioItem key={m.id} value={m.id}><span className="truncate font-mono text-xs">{m.displayName || m.id}</span></DropdownMenuRadioItem>
                    ))}
                  </DropdownMenuRadioGroup>
                </DropdownMenuGroup>
              </>
            ) : discovered.isPending ? (
              <>
                <DropdownMenuSeparator />
                <DropdownMenuItem disabled className="text-xs text-muted-foreground">Loading models…</DropdownMenuItem>
              </>
            ) : discovered.error ? (
              <>
                <DropdownMenuSeparator />
                <DropdownMenuItem
                  closeOnClick={false}
                  data-testid="work-runtime-models-retry"
                  onClick={() => discovered.retry()}
                  className="text-xs text-destructive"
                >
                  <span className="truncate">{discovered.error} · Retry</span>
                </DropdownMenuItem>
              </>
            ) : null}
          </DropdownMenuContent>
        </DropdownMenu>

        <DropdownMenu>
          <DropdownMenuTrigger
            disabled={isActive}
            data-testid="work-effort-trigger"
            className={cn(
              "inline-flex h-8 items-center gap-1 rounded-full border border-border/70 bg-card/80 px-2.5 text-xs font-medium text-muted-foreground transition-colors hover:bg-accent/70 hover:text-foreground disabled:opacity-60 sm:h-7",
              isActive && "hidden sm:inline-flex",
            )}
          >
            <span className="capitalize text-foreground">{displayEffort}</span>
            <ChevronDown className="size-3 opacity-70" />
          </DropdownMenuTrigger>
          <DropdownMenuContent align="start" side="top" sideOffset={6} className="w-36">
            <DropdownMenuGroup>
              <DropdownMenuLabel className="text-xs text-muted-foreground">Effort</DropdownMenuLabel>
              <DropdownMenuRadioGroup value={displayEffort} onValueChange={(v) => onUpdateThread({ effort: v || null })}>
                {effortOptions.map((level) => (
                  <DropdownMenuRadioItem key={level} value={level}><span className="capitalize">{level}</span></DropdownMenuRadioItem>
                ))}
              </DropdownMenuRadioGroup>
            </DropdownMenuGroup>
          </DropdownMenuContent>
        </DropdownMenu>

        {activeMachine ? (
          <span className="hidden h-7 max-w-36 min-w-0 items-center px-1.5 sm:inline-flex">
            <WorkMachineLabel online={machineOnline} label={activeMachine.displayName} className="max-w-full" />
          </span>
        ) : (
          <span className="hidden h-7 items-center gap-1 px-1.5 text-xs text-muted-foreground sm:inline-flex">
            <Monitor className="size-3.5 shrink-0" /><span>No machine</span>
          </span>
        )}

        {usageSummary && (
          <Tooltip>
            <TooltipTrigger
              render={
                <span
                  tabIndex={0}
                  data-testid="work-usage-indicator"
                  className={cn(
                    "hidden h-7 shrink-0 cursor-default items-center rounded-md px-1.5 font-mono text-xs tabular-nums focus-visible:ring-2 focus-visible:ring-ring focus-visible:outline-none sm:inline-flex",
                    usageSummary.highContext ? "font-medium text-warning" : "text-muted-foreground",
                  )}
                />
              }
            >
              {usageSummary.compact}
            </TooltipTrigger>
            <TooltipContent>
              <div className="flex flex-col gap-0.5 font-mono text-xs">
                {usageSummary.detailLines.map((line) => (
                  <span key={line}>{line}</span>
                ))}
              </div>
            </TooltipContent>
          </Tooltip>
        )}

        {showPhasePill && (
          <span
            data-testid="work-session-phase"
            className={cn(
              "hidden h-7 shrink-0 items-center gap-1 px-1.5 font-mono text-xs sm:inline-flex",
              isWaitingInput ? "font-medium text-warning" : "text-muted-foreground",
            )}
          >
            {isWaitingInput && <CircleHelp className="size-3 shrink-0" aria-hidden="true" />}
            <span>{formatWorkSessionPhase(effectivePhase, thread.status)}</span>
          </span>
        )}
      </div>

      {isActive && (
        <div className="flex shrink-0 items-center gap-1.5">
          {onChangeSendMode && (
            <div
              role="group"
              aria-label="Active turn send mode"
              data-testid="work-send-mode-toggle"
              className="inline-flex h-8 items-center rounded-full border border-border/70 bg-card/80 p-0.5 sm:h-7"
            >
              <button
                type="button"
                aria-pressed={effectiveSendMode === "steer"}
                disabled={!machineOnline}
                title={machineOnline ? "Steer the active turn immediately" : "Machine offline — prompts will queue"}
                data-testid="work-send-mode-steer"
                onClick={() => onChangeSendMode("steer")}
                className={cn(
                  "inline-flex h-full items-center rounded-full px-2 text-xs font-medium transition-colors focus-visible:ring-2 focus-visible:ring-ring focus-visible:outline-none disabled:cursor-not-allowed disabled:opacity-45",
                  effectiveSendMode === "steer"
                    ? "bg-primary text-primary-foreground"
                    : "text-muted-foreground hover:text-foreground",
                )}
              >
                Steer
              </button>
              <button
                type="button"
                aria-pressed={effectiveSendMode === "queue"}
                title="Queue as a follow-up prompt after this turn"
                data-testid="work-send-mode-queue"
                onClick={() => onChangeSendMode("queue")}
                className={cn(
                  "inline-flex h-full items-center rounded-full px-2 text-xs font-medium transition-colors focus-visible:ring-2 focus-visible:ring-ring focus-visible:outline-none",
                  effectiveSendMode === "queue"
                    ? "bg-primary text-primary-foreground"
                    : "text-muted-foreground hover:text-foreground",
                )}
              >
                Queue
              </button>
            </div>
          )}
          <Button type="button" variant="destructive" size="sm" disabled={stopping} data-testid="work-thread-stop-button" className="h-8 shrink-0 gap-1.5 px-2.5 text-xs sm:h-7 sm:px-3" onClick={onStop}>
            <Square className="size-2.5 fill-current" /><span>{stopping ? "Stopping…" : "Stop"}</span>
          </Button>
        </div>
      )}
    </div>
  )
})
