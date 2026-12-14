"use client"

import { memo, useMemo, useState } from "react"
import {
  isPresenceOnline,
  type WorkSessionUsage,
  type WorkThreadSummary,
} from "@alook/shared"
import { ChevronDown, Square, WifiOff } from "@/components/icons/lucide"
import { ProviderLogo } from "@/components/brand/provider-logo"
import { Badge } from "@/components/ui/badge"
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
  DropdownMenuSub,
  DropdownMenuSubContent,
  DropdownMenuSubTrigger,
  DropdownMenuTrigger,
} from "@/components/ui/dropdown-menu"
import { ScrollArea } from "@/components/ui/scroll-area"
import { Tooltip, TooltipContent, TooltipTrigger } from "@/components/ui/tooltip"
import type { MachineSummary } from "@/hooks/community/use-machines"
import { useRuntimeModels } from "@/hooks/community/use-runtime-models"
import { useDismissWhen } from "@/hooks/community/use-work-threads"
import { normalizeRuntimes } from "@/lib/community/bots/machines"
import { compactRuntimeLabel, formatWorkModelShortLabel, runtimeLabel } from "@/lib/community/bots/runtime-label"
import { isWorkThreadActiveStatus } from "@/lib/community/ws/work-events"
import {
  useWorkLiveTurnId,
  useWorkLiveTurnSessionPhase,
  useWorkLiveTurnUsage,
  type WorkLiveTurnPhase,
} from "@/stores/community/work-stream"
import { cn } from "@/lib/utils"
import { readCachedWorkRuntimeModel } from "./work-draft-store"
import { formatWorkSessionPhase, formatWorkUsageSummary } from "./work-running-bars"

export type WorkActiveSendMode = "steer" | "queue"

const DEFAULT_OPTION_VALUE = "__default__"
const USAGE_VISIBLE_THRESHOLD_PERCENT = 60
const USAGE_CRITICAL_THRESHOLD_PERCENT = 95

export const WorkThreadRuntimeBar = memo(function WorkThreadRuntimeBar({
  thread,
  machines,
  canChangeAgent = false,
  stopping = false,
  open: controlledOpen,
  onOpenChange: onControlledOpenChange,
  activeSendMode = "steer",
  sessionPhase,
  usage,
  onChangeSendMode,
  onUpdateThread,
  onStop,
}: {
  thread: WorkThreadSummary
  machines: readonly MachineSummary[]
  canChangeAgent?: boolean
  stopping?: boolean
  open?: boolean
  onOpenChange?: (open: boolean) => void
  activeSendMode?: WorkActiveSendMode
  sessionPhase?: WorkLiveTurnPhase
  usage?: WorkSessionUsage | null
  onChangeSendMode?: (mode: WorkActiveSendMode) => void
  onUpdateThread: (patch: { runtime?: string; model?: string | null; effort?: string | null }) => void
  onStop: () => void
}) {
  const [uncontrolledOpen, setUncontrolledOpen] = useState(false)
  const configOpen = controlledOpen !== undefined ? controlledOpen : uncontrolledOpen
  const setConfigOpen = (next: boolean) => {
    if (controlledOpen === undefined) setUncontrolledOpen(next)
    onControlledOpenChange?.(next)
  }
  const [agentSubOpen, setAgentSubOpen] = useState(false)
  const isActive = isWorkThreadActiveStatus(thread.status)
  const isWaitingInput = thread.status === "waiting_input"
  if (isActive && uncontrolledOpen) {
    setUncontrolledOpen(false)
  }
  useDismissWhen(isActive && Boolean(controlledOpen), () => {
    onControlledOpenChange?.(false)
  })
  if ((isActive || !configOpen) && agentSubOpen) {
    setAgentSubOpen(false)
  }
  const liveTurnId = useWorkLiveTurnId(thread.channelId)
  const liveSessionPhase = useWorkLiveTurnSessionPhase(thread.channelId)
  const liveUsage = useWorkLiveTurnUsage(thread.channelId)
  const liveMatchesThread = Boolean(liveTurnId && (!thread.activeTurnId || liveTurnId === thread.activeTurnId))
  const activeMachine = useMemo(() => (thread.machineId ? machines.find((m) => m.id === thread.machineId) : undefined), [machines, thread.machineId])
  const machineOnline = activeMachine ? isPresenceOnline(activeMachine.status) : true
  const runtimeOptions = useMemo(() => normalizeRuntimes(activeMachine, thread.runtime), [activeMachine, thread.runtime])
  const activeRuntimeOption = runtimeOptions.find((r) => r.id === thread.runtime)
  const discovered = useRuntimeModels(activeMachine?.id ?? "", thread.runtime, { open: configOpen && !isActive })
  const models = useMemo(() => activeRuntimeOption?.reasoning?.models ?? [], [activeRuntimeOption?.reasoning?.models])
  const matchedModel = useMemo(
    () => (thread.model ? models.find((m) => m.id === thread.model) ?? null : null),
    [models, thread.model],
  )
  const defaultModel = useMemo(
    () => models.find((m) => m.id === activeRuntimeOption?.reasoning?.defaultModelId) ?? null,
    [activeRuntimeOption?.reasoning?.defaultModelId, models],
  )
  const isStaleModel = Boolean(thread.model && models.length > 0 && !matchedModel)
  const selectedModel = matchedModel ?? (thread.model ? null : defaultModel)
  const effortOptions = useMemo(() => {
    const supported = selectedModel?.supportedReasoningEfforts
    if (supported) return supported.map((i) => i.value)
    return ["low", "medium", "high"]
  }, [selectedModel])
  const resolvedEffortOptions = useMemo(
    () => (thread.effort && !effortOptions.includes(thread.effort) ? [...effortOptions, thread.effort] : effortOptions),
    [effortOptions, thread.effort],
  )
  const effortSupported = resolvedEffortOptions.length > 0
  const rawDisplayModel = thread.model
    ? (matchedModel?.displayName || thread.model)
    : (defaultModel?.displayName ?? "Default")
  const shortModelLabel = isStaleModel ? thread.model! : formatWorkModelShortLabel(rawDisplayModel)
  const displayEffort = !effortSupported ? "off" : (thread.effort ?? "default")
  const effectivePhase = sessionPhase ?? (liveMatchesThread ? liveSessionPhase : undefined) ?? thread.sessionPhase
  const showPhasePill = isActive && (effectivePhase === "starting" || effectivePhase === "compacting")
  const effectiveUsage = usage !== undefined ? usage : ((liveMatchesThread ? liveUsage : null) ?? thread.lastUsage ?? null)
  const usageSummary = useMemo(
    () => (effectiveUsage ? formatWorkUsageSummary(effectiveUsage) : null),
    [effectiveUsage],
  )
  const showUsage = Boolean(
    usageSummary
    && usageSummary.contextPercent !== null
    && usageSummary.contextPercent >= USAGE_VISIBLE_THRESHOLD_PERCENT,
  )
  const isCriticalContext = Boolean(
    usageSummary?.contextPercent !== null
    && usageSummary?.contextPercent !== undefined
    && usageSummary.contextPercent >= USAGE_CRITICAL_THRESHOLD_PERCENT,
  )
  const effectiveSendMode: WorkActiveSendMode = machineOnline ? activeSendMode : "queue"
  const resolvedRuntimes = runtimeOptions.length > 0 ? runtimeOptions : [{ id: thread.runtime, unhealthy: false }]
  const compactAgentLabel = compactRuntimeLabel(thread.runtime)

  return (
    <div
      data-slot="work-thread-runtime-bar"
      className="ml-(--community-composer-inline-start) mr-(--community-composer-inline-end) flex flex-wrap items-center justify-between gap-x-2 gap-y-1 pt-1 pb-1.5 sm:flex-nowrap"
    >
      <div className="flex min-w-0 flex-1 items-center gap-1.5">
        <DropdownMenu
          open={!isActive && configOpen}
          onOpenChange={(open) => {
            const nextOpen = !isActive && open
            setConfigOpen(nextOpen)
            if (activeMachine?.id) discovered.onOpenChange(nextOpen)
          }}
        >
          <DropdownMenuTrigger
            render={
              <Button
                type="button"
                variant="ghost"
                size="sm"
                disabled={isActive}
                data-testid="work-runtime-trigger"
                className={cn(
                  "h-8 min-h-8 min-w-0 gap-1.5 rounded-lg px-2 text-xs font-medium text-foreground/90 hover:bg-accent/70 hover:text-foreground disabled:opacity-60 sm:h-7 sm:min-h-0",
                  isActive ? "max-w-32 sm:max-w-none" : "max-w-full sm:max-w-none",
                )}
              />
            }
          >
            <ProviderLogo provider={thread.runtime} className="size-3.5 shrink-0" />
            <span className="truncate">{compactAgentLabel}</span>
            <span aria-hidden="true" className={cn("text-muted-foreground/45", isActive && "hidden sm:inline")}>·</span>
            <span
              title={isStaleModel ? (thread.model ?? undefined) : undefined}
              className={cn("max-w-36 truncate text-xs text-muted-foreground sm:max-w-48", isActive && "hidden sm:inline")}
            >
              {shortModelLabel}
            </span>
            {effortSupported && thread.effort && (
              <>
                <span aria-hidden="true" className="hidden text-muted-foreground/45 sm:inline">·</span>
                <span className="hidden shrink-0 capitalize text-muted-foreground sm:inline">{displayEffort}</span>
              </>
            )}
            <ChevronDown className="size-3 shrink-0 text-muted-foreground" />
          </DropdownMenuTrigger>
          <DropdownMenuContent
            align="start"
            side="top"
            sideOffset={8}
            data-testid="work-runtime-popover"
            className="w-60"
          >
            <DropdownMenuGroup>
              <DropdownMenuLabel className="flex items-center justify-between gap-2 py-1.5">
                <span className="truncate">{compactAgentLabel}</span>
                {activeMachine && !machineOnline && (
                  <span className="inline-flex shrink-0 items-center gap-1 text-xs font-normal text-muted-foreground/80">
                    <WifiOff className="size-3" aria-hidden="true" />
                    <span>Offline</span>
                  </span>
                )}
              </DropdownMenuLabel>
              {models.length > 0 ? (
                <DropdownMenuRadioGroup
                  value={thread.model ?? DEFAULT_OPTION_VALUE}
                  onValueChange={(next) => {
                    onUpdateThread({ model: next === DEFAULT_OPTION_VALUE ? null : next })
                  }}
                >
                  {(() => {
                    const modelItems = (
                      <>
                        <DropdownMenuRadioItem
                          value={DEFAULT_OPTION_VALUE}
                          closeOnClick
                          data-testid="work-model-option-default"
                        >
                          <span className="truncate">Default</span>
                        </DropdownMenuRadioItem>
                        {isStaleModel && thread.model && (
                          <DropdownMenuRadioItem
                            value={thread.model}
                            closeOnClick
                            data-testid={`work-model-option-${thread.model}`}
                          >
                            <span className="truncate" title={thread.model}>{thread.model}</span>
                          </DropdownMenuRadioItem>
                        )}
                        {models.map((m) => (
                          <DropdownMenuRadioItem
                            key={m.id}
                            value={m.id}
                            closeOnClick
                            data-testid={`work-model-option-${m.id}`}
                          >
                            <span className="truncate" title={m.id}>{formatWorkModelShortLabel(m.displayName || m.id)}</span>
                          </DropdownMenuRadioItem>
                        ))}
                      </>
                    )
                    return models.length > 6 ? (
                      <ScrollArea
                        className="min-w-0 overflow-hidden"
                        viewportClassName="max-h-56 overscroll-contain scroll-fade-y scroll-fade-4"
                      >
                        {modelItems}
                      </ScrollArea>
                    ) : (
                      modelItems
                    )
                  })()}
                </DropdownMenuRadioGroup>
              ) : discovered.isPending ? (
                <DropdownMenuItem disabled>Loading models…</DropdownMenuItem>
              ) : discovered.error ? (
                <DropdownMenuItem
                  variant="destructive"
                  closeOnClick={false}
                  data-testid="work-runtime-models-retry"
                  onClick={() => discovered.retry()}
                >
                  <span className="truncate">{discovered.error} · Retry</span>
                </DropdownMenuItem>
              ) : (
                <DropdownMenuRadioGroup
                  value={DEFAULT_OPTION_VALUE}
                  onValueChange={() => onUpdateThread({ model: null })}
                >
                  <DropdownMenuRadioItem
                    value={DEFAULT_OPTION_VALUE}
                    closeOnClick
                    data-testid="work-model-option-default"
                  >
                    <span className="truncate">Default</span>
                  </DropdownMenuRadioItem>
                </DropdownMenuRadioGroup>
              )}
            </DropdownMenuGroup>

            <DropdownMenuSeparator className="-mx-1.5 my-1.5" />

            {canChangeAgent && (
              <DropdownMenuSub open={agentSubOpen} onOpenChange={setAgentSubOpen}>
                <DropdownMenuSubTrigger data-testid="work-runtime-sub-trigger">
                  <span className="min-w-0 flex-1 truncate">Agent</span>
                  <span className="inline-flex shrink-0 items-center gap-1.5 text-xs text-muted-foreground">
                    <ProviderLogo provider={thread.runtime} className="size-3.5 shrink-0" />
                    <span>{compactAgentLabel}</span>
                  </span>
                </DropdownMenuSubTrigger>
                <DropdownMenuSubContent align="end" alignOffset={-6} sideOffset={10} className="w-48">
                  <DropdownMenuRadioGroup
                    value={thread.runtime}
                    onValueChange={(next) => {
                      if (next && next !== thread.runtime) {
                        const savedForRuntime = readCachedWorkRuntimeModel(next)
                        const nextModels = runtimeOptions.find((r) => r.id === next)?.reasoning?.models ?? []
                        const savedModelValid = !savedForRuntime?.model
                          || nextModels.length === 0
                          || nextModels.some((m) => m.id === savedForRuntime.model)
                        onUpdateThread({
                          runtime: next,
                          model: savedModelValid ? (savedForRuntime?.model ?? null) : null,
                          effort: savedModelValid ? (savedForRuntime?.effort ?? null) : null,
                        })
                      }
                      setAgentSubOpen(false)
                    }}
                  >
                    {resolvedRuntimes.map((opt) => (
                      <DropdownMenuRadioItem
                        key={opt.id}
                        value={opt.id}
                        closeOnClick={false}
                        disabled={opt.unhealthy}
                        title={runtimeLabel(opt.id)}
                        data-testid={`work-runtime-option-${opt.id}`}
                      >
                        <ProviderLogo provider={opt.id} className="size-3.5 shrink-0" />
                        <span className="truncate">{compactRuntimeLabel(opt.id)}</span>
                      </DropdownMenuRadioItem>
                    ))}
                  </DropdownMenuRadioGroup>
                </DropdownMenuSubContent>
              </DropdownMenuSub>
            )}

            <DropdownMenuSub>
              <DropdownMenuSubTrigger
                disabled={!effortSupported}
                data-testid="work-effort-sub-trigger"
                className="data-disabled:pointer-events-none data-disabled:opacity-50"
              >
                <span className="min-w-0 flex-1 truncate">Effort</span>
                <span className="shrink-0 text-xs capitalize text-muted-foreground">{displayEffort}</span>
              </DropdownMenuSubTrigger>
              <DropdownMenuSubContent align="end" alignOffset={-6} sideOffset={10} className="w-40">
                <DropdownMenuRadioGroup
                  value={thread.effort ?? DEFAULT_OPTION_VALUE}
                  onValueChange={(next) => {
                    onUpdateThread({ effort: next === DEFAULT_OPTION_VALUE ? null : next })
                  }}
                >
                  <DropdownMenuRadioItem
                    value={DEFAULT_OPTION_VALUE}
                    closeOnClick
                    data-testid="work-effort-option-default"
                  >
                    <span className="truncate">Default</span>
                  </DropdownMenuRadioItem>
                  {resolvedEffortOptions.map((level) => (
                    <DropdownMenuRadioItem
                      key={level}
                      value={level}
                      closeOnClick
                      data-testid={`work-effort-option-${level}`}
                    >
                      <span className="truncate capitalize">{level}</span>
                    </DropdownMenuRadioItem>
                  ))}
                </DropdownMenuRadioGroup>
              </DropdownMenuSubContent>
            </DropdownMenuSub>
          </DropdownMenuContent>
        </DropdownMenu>

        {activeMachine && !machineOnline && (
          <Badge
            variant="secondary"
            data-testid="work-runtime-offline-badge"
            className="h-5 shrink-0 gap-1 px-1.5 text-xs font-medium text-muted-foreground"
          >
            <WifiOff className="size-3" aria-hidden="true" />
            <span>Offline</span>
          </Badge>
        )}

        {showPhasePill && (
          <span
            data-testid="work-session-phase"
            className="hidden h-7 shrink-0 items-center gap-1 px-1.5 font-mono text-xs text-muted-foreground sm:inline-flex"
          >
            <span>{formatWorkSessionPhase(effectivePhase, thread.status)}</span>
          </span>
        )}
      </div>

      <div className="flex shrink-0 items-center gap-1.5">
        {showUsage && usageSummary && (
          <Tooltip>
            <TooltipTrigger
              render={
                <span
                  tabIndex={0}
                  data-testid="work-usage-indicator"
                  className={cn(
                    "hidden h-7 shrink-0 cursor-default items-center gap-1.5 rounded-md px-1.5 font-mono text-xs tabular-nums focus-visible:ring-2 focus-visible:ring-ring focus-visible:outline-none sm:inline-flex",
                    isCriticalContext
                      ? "font-semibold text-destructive"
                      : usageSummary.highContext
                        ? "font-medium text-warning"
                        : "text-muted-foreground",
                  )}
                />
              }
            >
              <span
                aria-hidden="true"
                className={cn(
                  "size-1.5 shrink-0 rounded-full",
                  isCriticalContext
                    ? "bg-destructive"
                    : usageSummary.highContext
                      ? "bg-warning"
                      : "bg-muted-foreground/55",
                )}
              />
              <span>{Math.round(usageSummary.contextPercent!)}%</span>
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

        {isActive && (
          <>
            {onChangeSendMode && !isWaitingInput && (
              <DropdownMenu>
                <DropdownMenuTrigger
                  render={
                    <Button
                      type="button"
                      variant="outline"
                      size="sm"
                      aria-label="Active turn send mode"
                      data-testid="work-send-mode-select"
                      className="h-8 min-h-8 shrink-0 gap-1 px-2.5 text-xs font-medium sm:h-7 sm:min-h-0"
                    />
                  }
                >
                  <span>{effectiveSendMode === "steer" ? "Steer" : "Queue"}</span>
                  <ChevronDown className="size-3 text-muted-foreground" aria-hidden="true" />
                </DropdownMenuTrigger>
                <DropdownMenuContent align="end" side="top" sideOffset={6} className="w-56">
                  <DropdownMenuRadioGroup
                    value={effectiveSendMode}
                    onValueChange={(next) => {
                      if (next === "steer" || next === "queue") onChangeSendMode(next)
                    }}
                  >
                    <DropdownMenuRadioItem
                      value="steer"
                      closeOnClick
                      disabled={!machineOnline}
                      data-testid="work-send-mode-steer"
                      className="flex-col items-start gap-0.5 py-2"
                    >
                      <span className="text-sm font-medium">Steer</span>
                      <span className="text-xs text-muted-foreground">
                        {machineOnline ? "Redirect active turn" : "Machine offline — prompts queue"}
                      </span>
                    </DropdownMenuRadioItem>
                    <DropdownMenuRadioItem
                      value="queue"
                      closeOnClick
                      data-testid="work-send-mode-queue"
                      className="flex-col items-start gap-0.5 py-2"
                    >
                      <span className="text-sm font-medium">Queue</span>
                      <span className="text-xs text-muted-foreground">Send after current turn</span>
                    </DropdownMenuRadioItem>
                  </DropdownMenuRadioGroup>
                </DropdownMenuContent>
              </DropdownMenu>
            )}
            <Tooltip>
              <TooltipTrigger
                render={
                  <Button
                    type="button"
                    variant="ghost"
                    size="sm"
                    disabled={stopping}
                    title="Stop (Esc)"
                    data-testid="work-thread-stop-button"
                    className="h-8 min-h-8 shrink-0 gap-1.5 border border-destructive/25 px-2.5 text-xs font-medium text-destructive hover:bg-destructive/10 hover:text-destructive sm:h-7 sm:min-h-0"
                    onClick={onStop}
                  />
                }
              >
                <Square className="size-2.5 fill-current" />
                <span>{stopping ? "Stopping…" : "Stop"}</span>
              </TooltipTrigger>
              <TooltipContent>Stop (Esc)</TooltipContent>
            </Tooltip>
          </>
        )}
      </div>
    </div>
  )
})
