"use client"

import { useMemo } from "react"
import { isPresenceOnline, type WorkThreadSummary } from "@alook/shared"
import { ChevronDown, Monitor, Square } from "lucide-react"
import { ProviderLogo } from "@/components/brand/provider-logo"
import { PresenceStatus } from "@/components/community/presence-status"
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
import type { MachineSummary } from "@/hooks/community/use-machines"
import { useRuntimeModels } from "@/hooks/community/use-runtime-models"
import { normalizeRuntimes } from "@/lib/community/bots/machines"
import { runtimeLabel } from "@/lib/community/bots/runtime-label"

export function WorkThreadRuntimeBar({ thread, machines, stopping = false, onUpdateThread, onStop }: {
  thread: WorkThreadSummary
  machines: readonly MachineSummary[]
  stopping?: boolean
  onUpdateThread: (patch: { runtime?: string; model?: string | null; effort?: string | null }) => void
  onStop: () => void
}) {
  const isRunning = thread.status === "running"
  const activeMachine = useMemo(() => (thread.machineId ? machines.find((m) => m.id === thread.machineId) : undefined), [machines, thread.machineId])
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

  return (
    <div data-slot="work-thread-runtime-bar" className="flex items-center justify-between gap-2 pl-(--community-composer-inline-start) pr-(--community-composer-inline-end) pt-1.5 pb-1.5">
      <div className="flex min-w-0 flex-1 items-center gap-1.5">
        <DropdownMenu onOpenChange={(open) => { if (activeMachine?.id) discovered.onOpenChange(open) }}>
          <DropdownMenuTrigger
            disabled={isRunning}
            data-testid="work-runtime-trigger"
            className="inline-flex h-8 min-w-0 max-w-44 items-center gap-1.5 rounded-full border border-border/70 bg-card/80 px-2.5 text-xs font-medium text-foreground transition-colors hover:bg-accent/70 disabled:opacity-60 sm:h-7 sm:max-w-none"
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
            disabled={isRunning}
            data-testid="work-effort-trigger"
            className="inline-flex h-8 items-center gap-1 rounded-full border border-border/70 bg-card/80 px-2.5 text-xs font-medium text-muted-foreground transition-colors hover:bg-accent/70 hover:text-foreground disabled:opacity-60 sm:h-7"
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
          <span className="hidden h-7 max-w-36 items-center px-1.5 text-xs text-muted-foreground sm:inline-flex">
            <PresenceStatus online={isPresenceOnline(activeMachine.status)} label={activeMachine.displayName} className="max-w-28 truncate text-xs" />
          </span>
        ) : (
          <span className="hidden h-7 items-center gap-1 px-1.5 text-xs text-muted-foreground sm:inline-flex">
            <Monitor className="size-3.5 shrink-0" /><span>No machine</span>
          </span>
        )}
      </div>

      {isRunning && (
        <Button type="button" variant="destructive" size="sm" disabled={stopping} data-testid="work-thread-stop-button" className="h-8 shrink-0 gap-1.5 px-3 text-xs sm:h-7" onClick={onStop}>
          <Square className="size-2.5 fill-current" /><span>{stopping ? "Stopping…" : "Stop"}</span>
        </Button>
      )}
    </div>
  )
}
