"use client"

import { useMemo, useState } from "react"
import { useQuery } from "@tanstack/react-query"
import {
  ArrowRight,
  ArrowUp,
  ArrowUpRight,
  Check,
  Loader2,
  Monitor,
  TriangleAlertIcon,
} from "@/components/icons/lucide"
import { ProviderLogo } from "@/components/brand/provider-logo"
import { Button } from "@/components/ui/button"
import { Popover, PopoverContent, PopoverTrigger } from "@/components/ui/popover"
import { ScrollArea } from "@/components/ui/scroll-area"
import { Tooltip, TooltipContent, TooltipTrigger } from "@/components/ui/tooltip"
import { useOfflineMachinesWithActiveBots } from "@/hooks/community/use-offline-machines-with-active-bots"
import { useHydratedClient } from "@/hooks/use-hydrated-client"
import { useOptionalCommunityDbRegistry } from "@/lib/community-db/projections"
import { machineName } from "@/lib/community/bots/machine-name"
import { machinesOptions, type MachineSummary } from "@/lib/community/bots/machines"
import { runtimeLabel } from "@/lib/community/bots/runtime-label"
import {
  formatRuntimeVersion,
  getRuntimeUpdateEntry,
  hasOnlineMachineWithRuntimes,
  latestRuntimeVersionsOptions,
  selectBatchUpgradableRuntimes,
  selectUpgradableMachineRuntimes,
  useRuntimeUpdateStates,
  useTriggerRuntimeUpdate,
  type RuntimeUpdateTarget,
} from "@/lib/community/bots/runtime-updates"
import { tid } from "@/lib/community/testids"
import { timeAgo } from "@/lib/time"
import { useCommunityPreviewNavigation } from "../community-preview-navigation"

const EMPTY_MACHINES: readonly MachineSummary[] = Object.freeze([])
const EMPTY_VERSIONS: Readonly<Record<string, string | null>> = Object.freeze({})

export function OfflineMachineRailAlert({
  onOpenMachines,
  onTriggerRuntimeUpdate,
  onTriggerAllRuntimeUpdates,
}: {
  onOpenMachines?: () => void
  onTriggerRuntimeUpdate?: (input: RuntimeUpdateTarget) => void | Promise<void>
  onTriggerAllRuntimeUpdates?: (targets: readonly RuntimeUpdateTarget[]) => void | Promise<void>
}) {
  const isPreview = useCommunityPreviewNavigation()
  const hydratedClient = useHydratedClient()
  const registry = useOptionalCommunityDbRegistry()
  const enabled = !isPreview && hydratedClient && Boolean(registry)
  const [open, setOpen] = useState(false)
  const [tooltipOpen, setTooltipOpen] = useState(false)

  const machines = useQuery({ ...machinesOptions(), enabled }).data?.machines ?? EMPTY_MACHINES
  const affected = useOfflineMachinesWithActiveBots(enabled)
  const latestEnabled = enabled && hasOnlineMachineWithRuntimes(machines)
  const latestQuery = useQuery({ ...latestRuntimeVersionsOptions(), enabled: latestEnabled })
  const latestVersions = latestEnabled ? (latestQuery.data?.versions ?? EMPTY_VERSIONS) : EMPTY_VERSIONS
  const updateStates = useRuntimeUpdateStates()
  const defaults = useTriggerRuntimeUpdate()
  const triggerUpdate = onTriggerRuntimeUpdate ?? defaults.triggerUpdate
  const triggerAll =
    onTriggerAllRuntimeUpdates
    ?? (onTriggerRuntimeUpdate
      ? async (targets: readonly RuntimeUpdateTarget[]) => {
          await Promise.allSettled(targets.map((target) => onTriggerRuntimeUpdate(target)))
        }
      : defaults.triggerAllUpdates)

  const upgradable = useMemo(
    () => (latestEnabled ? selectUpgradableMachineRuntimes(machines, latestVersions) : []),
    [latestEnabled, machines, latestVersions],
  )
  const upgradableCount = upgradable.reduce((sum, entry) => sum + entry.runtimes.length, 0)
  const batch = useMemo(
    () => selectBatchUpgradableRuntimes(upgradable, updateStates),
    [upgradable, updateStates],
  )
  const showUpdateAll = batch.targets.length > 0 || batch.inFlightCount > 0
  const batchUpdating = batch.targets.length === 0 && batch.inFlightCount > 0
  const hasOffline = affected.length > 0
  const hasCliUpdates = upgradableCount > 0
  if (!enabled || (!hasOffline && !hasCliUpdates)) return null

  const offlineCount = affected.length
  const badgeCount = hasOffline ? offlineCount : upgradableCount
  const label = hasOffline
    ? `${offlineCount} offline ${offlineCount === 1 ? "machine" : "machines"} with active bots`
    : `${upgradableCount} CLI ${upgradableCount === 1 ? "update" : "updates"} available`
  const handleOpenMachines = () => {
    setOpen(false)
    onOpenMachines?.()
  }

  const updatesHeader = (divider: boolean, openIcon: boolean) => (
    <div
      className={`flex items-center justify-between gap-2 border-b border-border/70 px-3 py-2.5${
        divider ? " border-t border-border/70" : ""
      }`}
    >
      <div className="flex min-w-0 items-center gap-2">
        <span className="grid size-6 shrink-0 place-items-center rounded-md bg-warning/15 text-warning">
          <ArrowUp size={14} />
        </span>
        <span className="truncate text-xs font-semibold text-foreground">
          CLI updates available
        </span>
      </div>
      <div className="flex shrink-0 items-center gap-1.5">
        <span className="rounded-full bg-warning/15 px-2 py-0.5 text-xs font-medium text-warning">
          {upgradableCount === 1 ? "1 update" : `${upgradableCount} updates`}
        </span>
        {openIcon && onOpenMachines ? (
          <Tooltip>
            <TooltipTrigger
              render={
                <Button
                  type="button"
                  variant="ghost"
                  size="icon-xs"
                  data-testid={tid.serverRailOfflineMachinesOpen}
                  aria-label="Open Machines"
                  onClick={handleOpenMachines}
                  className="text-muted-foreground hover:text-foreground"
                >
                  <ArrowUpRight className="size-3.5" aria-hidden />
                </Button>
              }
            />
            <TooltipContent side="top" sideOffset={4}>Open Machines</TooltipContent>
          </Tooltip>
        ) : null}
      </div>
    </div>
  )

  return (
    <Popover
      open={open}
      onOpenChange={(next) => {
        setOpen(next)
        if (next) setTooltipOpen(false)
      }}
    >
      <Tooltip
        open={open ? false : tooltipOpen}
        onOpenChange={(next) => {
          if (!open) setTooltipOpen(next)
        }}
      >
        <TooltipTrigger
          render={
            <div className="relative flex w-full justify-center">
              <PopoverTrigger
                render={
                  <button
                    type="button"
                    data-testid={hasOffline ? tid.serverRailOfflineMachines : tid.serverRailRuntimeUpdates}
                    aria-label={label}
                    className={
                      hasOffline
                        ? "relative grid size-10 shrink-0 place-items-center rounded-full bg-destructive text-background shadow-md ring-2 ring-destructive/30 transition-colors duration-150 hover:rounded-2xl hover:bg-destructive/90 hover:ring-destructive/50 focus-visible:ring-2 focus-visible:ring-ring focus-visible:outline-none"
                        : "relative grid size-10 shrink-0 place-items-center rounded-full border border-warning/45 bg-card text-warning shadow-sm ring-1 ring-warning/20 transition-colors duration-150 hover:rounded-2xl hover:bg-accent hover:ring-warning/35 focus-visible:ring-2 focus-visible:ring-ring focus-visible:outline-none"
                    }
                  >
                    {hasOffline ? (
                      <TriangleAlertIcon size={20} className="shrink-0" />
                    ) : (
                      <ArrowUp size={18} className="shrink-0" />
                    )}
                    <span
                      aria-hidden
                      className={`pointer-events-none absolute -top-1 -right-1 grid min-w-4 place-items-center rounded-full px-1 text-xs font-bold leading-4 text-background ring-2 ring-background ${
                        hasOffline ? "bg-foreground" : "bg-warning"
                      }`}
                    >
                      {badgeCount > 9 ? "9+" : badgeCount}
                    </span>
                  </button>
                }
              />
            </div>
          }
        />
        <TooltipContent side="right" sideOffset={8}>{label}</TooltipContent>
      </Tooltip>

      <PopoverContent
        side="right"
        align="end"
        sideOffset={10}
        data-testid={hasOffline ? tid.serverRailOfflineMachinesPopover : tid.serverRailRuntimeUpdatesPopover}
        className={hasCliUpdates ? "w-80 max-w-[calc(var(--app-safe-width)-4.5rem)] p-0" : "w-72 p-0"}
      >
        {hasOffline ? (
          <div className="flex items-center justify-between gap-2 border-b border-border/70 px-3 py-2.5">
            <div className="flex min-w-0 items-center gap-2">
              <span className="grid size-6 shrink-0 place-items-center rounded-md bg-destructive/15 text-destructive">
                <TriangleAlertIcon size={14} />
              </span>
              <span className="truncate text-xs font-semibold text-foreground">Offline machines</span>
            </div>
            <span className="shrink-0 rounded-full bg-destructive/15 px-2 py-0.5 text-xs font-medium text-destructive">
              {offlineCount} offline
            </span>
          </div>
        ) : (
          updatesHeader(false, true)
        )}

        <ScrollArea className="max-h-72">
          {hasOffline ? (
            <div className="divide-y divide-border/50 p-1.5">
              {affected.map(({ machine, activeBotCount }) => (
                <button
                  key={machine.id}
                  type="button"
                  data-testid={tid.serverRailOfflineMachineRow(machine.id)}
                  onClick={handleOpenMachines}
                  className="flex w-full items-start gap-2.5 rounded-md px-2 py-2 text-left transition-colors hover:bg-accent/70 focus-visible:ring-2 focus-visible:ring-ring focus-visible:outline-none"
                >
                  <Monitor size={15} className="mt-0.5 shrink-0 text-destructive" />
                  <div className="min-w-0 flex-1">
                    <div className="flex items-baseline justify-between gap-2">
                      <span className="truncate text-sm font-medium text-foreground">
                        {machineName(machine)}
                      </span>
                      <span className="shrink-0 text-xs text-muted-foreground">
                        {machine.lastSeenAt ? `Last seen ${timeAgo(machine.lastSeenAt)}` : "Not connected yet"}
                      </span>
                    </div>
                    <p className="mt-0.5 truncate text-xs text-muted-foreground">
                      {activeBotCount === 1 ? "1 bot offline" : `${activeBotCount} bots offline`}
                    </p>
                  </div>
                </button>
              ))}
            </div>
          ) : null}

          {hasCliUpdates ? (
            <div data-testid={tid.serverRailRuntimeUpdatesSection}>
              {hasOffline ? updatesHeader(true, false) : null}
              <div className="divide-y divide-border/50 p-2">
                {upgradable.map(({ machine, runtimes }) => (
                  <div key={machine.id} className="py-1.5 first:pt-0 last:pb-0">
                    <div className="mb-1 flex items-center gap-1.5 px-1">
                      <Monitor size={13} className="shrink-0 text-muted-foreground" />
                      <span className="truncate text-xs font-medium text-muted-foreground">
                        {machineName(machine)}
                      </span>
                    </div>
                    <div className="flex flex-col gap-1">
                      {runtimes.map(({ runtime, latestVersion }) => {
                        const state = getRuntimeUpdateEntry(updateStates, machine.id, runtime.id, latestVersion)
                        const isBusy = state?.status === "queued" || state?.status === "updating"
                        const isSucceeded = state?.status === "succeeded"
                        const isFailed = state?.status === "failed"
                        const updatedLabel = formatRuntimeVersion(state?.newVersion ?? latestVersion)
                        return (
                          <div
                            key={runtime.id}
                            data-testid={tid.serverRailRuntimeUpdateRow(machine.id, runtime.id)}
                            className="flex items-center justify-between gap-2 rounded-md px-1.5 py-1.5"
                          >
                            <div className="flex min-w-0 flex-1 items-start gap-2">
                              <ProviderLogo provider={runtime.id} className="mt-0.5 size-3.5 shrink-0" />
                              <div className="min-w-0 flex-1">
                                <p className="truncate text-sm font-medium leading-tight text-foreground">
                                  {runtimeLabel(runtime.id)}
                                </p>
                                {isSucceeded ? (
                                  <p className="mt-0.5 inline-flex items-center gap-1 text-xs font-medium text-(--approval-pass)">
                                    <Check className="size-3 shrink-0" aria-hidden />
                                    <span>{updatedLabel ? `Updated to ${updatedLabel}` : "Updated"}</span>
                                  </p>
                                ) : isFailed ? (
                                  <p className="mt-0.5 line-clamp-2 text-xs leading-snug text-destructive">
                                    {state?.errorMessage || "Couldn’t complete the update."}
                                  </p>
                                ) : (
                                  <p className="mt-0.5 truncate font-mono text-xs text-muted-foreground">
                                    <span>{formatRuntimeVersion(runtime.version)}</span>
                                    <span aria-hidden className="mx-1 text-warning">→</span>
                                    <span className="font-medium text-foreground">
                                      {formatRuntimeVersion(latestVersion)}
                                    </span>
                                  </p>
                                )}
                              </div>
                            </div>
                            {isSucceeded ? (
                              <span
                                className="grid size-6 shrink-0 place-items-center text-(--approval-pass)"
                                aria-label={`${runtimeLabel(runtime.id)} updated`}
                              >
                                <Check className="size-4" aria-hidden />
                              </span>
                            ) : (
                              <Button
                                type="button"
                                size="xs"
                                variant={isBusy || isFailed ? "secondary" : "default"}
                                disabled={isBusy}
                                className={isBusy ? "shrink-0 gap-1" : "shrink-0"}
                                onClick={() => void triggerUpdate({ machineId: machine.id, runtimeId: runtime.id })}
                              >
                                {isBusy ? (
                                  <>
                                    <Loader2 className="size-3 animate-spin" aria-hidden />
                                    {state?.status === "queued" ? "Queued…" : "Updating…"}
                                  </>
                                ) : isFailed ? (
                                  "Try again"
                                ) : (
                                  "Update"
                                )}
                              </Button>
                            )}
                          </div>
                        )
                      })}
                    </div>
                  </div>
                ))}
              </div>
            </div>
          ) : null}
        </ScrollArea>

        {hasOffline || showUpdateAll ? (
          <div className="flex items-center gap-2 border-t border-border/70 p-2">
            {showUpdateAll ? (
              <Button
                type="button"
                variant="default"
                size="sm"
                disabled={batchUpdating}
                data-testid={tid.serverRailRuntimeUpdatesAll}
                onClick={() => void triggerAll(batch.targets)}
                className={hasOffline ? "min-w-0 flex-1 gap-1.5 whitespace-nowrap" : "w-full gap-1.5 whitespace-nowrap"}
              >
                {batchUpdating ? (
                  <Loader2 className="size-3.5 shrink-0 animate-spin" aria-hidden />
                ) : (
                  <ArrowUp className="size-3.5 shrink-0" aria-hidden />
                )}
                <span>
                  {batchUpdating
                    ? "Updating…"
                    : batch.targets.length > 1
                      ? `Update all (${batch.targets.length})`
                      : "Update all"}
                </span>
              </Button>
            ) : null}
            {hasOffline ? (
              <Button
                type="button"
                variant="secondary"
                size="sm"
                data-testid={tid.serverRailOfflineMachinesOpen}
                onClick={handleOpenMachines}
                className={showUpdateAll ? "shrink-0 gap-1.5 whitespace-nowrap" : "w-full justify-between"}
              >
                <span>Open Machines</span>
                <ArrowRight size={14} />
              </Button>
            ) : null}
          </div>
        ) : null}
      </PopoverContent>
    </Popover>
  )
}
