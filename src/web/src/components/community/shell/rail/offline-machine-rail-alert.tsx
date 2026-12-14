"use client"

import { useMemo, useState } from "react"
import { useQuery } from "@tanstack/react-query"
import { ArrowRight, ArrowUp, Loader2, Monitor, TriangleAlertIcon } from "@/components/icons/lucide"
import { Button } from "@/components/ui/button"
import { Popover, PopoverContent, PopoverTrigger } from "@/components/ui/popover"
import { ScrollArea } from "@/components/ui/scroll-area"
import { Tooltip, TooltipContent, TooltipTrigger } from "@/components/ui/tooltip"
import { useOfflineMachinesWithActiveBots } from "@/hooks/community/use-offline-machines-with-active-bots"
import { useOptionalCommunityDbRegistry } from "@/lib/community-db/projections"
import { machineName } from "@/lib/community/bots/machine-name"
import { machinesOptions, type MachineSummary } from "@/lib/community/bots/machines"
import {
  countUpgradableRuntimes,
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
import { useHydratedClient } from "@/hooks/use-hydrated-client"
import {
  RailRuntimeUpdatesHeader,
  RailRuntimeUpdatesSection,
} from "./rail-runtime-updates-section"

const EMPTY_MACHINES: readonly MachineSummary[] = Object.freeze([])
const EMPTY_RUNTIME_VERSIONS: Readonly<Record<string, string | null>> = Object.freeze({})

function formatOfflineBotCount(count: number): string {
  return count === 1 ? "1 bot offline" : `${count} bots offline`
}

function formatCliUpdateAlertLabel(count: number): string {
  return count === 1 ? "1 CLI update available" : `${count} CLI updates available`
}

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

  const machinesQuery = useQuery({
    ...machinesOptions(),
    enabled,
  })
  const machines = useMemo(
    () => machinesQuery.data?.machines ?? EMPTY_MACHINES,
    [machinesQuery.data?.machines],
  )
  const affected = useOfflineMachinesWithActiveBots(enabled)
  const latestVersionsEnabled = enabled && hasOnlineMachineWithRuntimes(machines)
  const latestVersionsQuery = useQuery({
    ...latestRuntimeVersionsOptions(),
    enabled: latestVersionsEnabled,
  })
  const latestVersions = latestVersionsEnabled
    ? (latestVersionsQuery.data?.versions ?? EMPTY_RUNTIME_VERSIONS)
    : EMPTY_RUNTIME_VERSIONS
  const runtimeUpdateStates = useRuntimeUpdateStates()
  const {
    triggerUpdate: defaultTriggerUpdate,
    triggerAllUpdates: defaultTriggerAllUpdates,
    clearCompletedUpdates,
  } = useTriggerRuntimeUpdate()
  const triggerUpdate = onTriggerRuntimeUpdate ?? defaultTriggerUpdate
  const triggerAllUpdates =
    onTriggerAllRuntimeUpdates
    ?? (onTriggerRuntimeUpdate
      ? async (targets: readonly RuntimeUpdateTarget[]) => {
          await Promise.allSettled(targets.map((target) => onTriggerRuntimeUpdate(target)))
        }
      : defaultTriggerAllUpdates)

  const upgradableMachines = useMemo(
    () => (enabled ? selectUpgradableMachineRuntimes(machines, latestVersions) : []),
    [enabled, machines, latestVersions],
  )
  const upgradableCount = useMemo(
    () => countUpgradableRuntimes(upgradableMachines),
    [upgradableMachines],
  )
  const batchUpdates = useMemo(
    () => selectBatchUpgradableRuntimes(upgradableMachines, runtimeUpdateStates),
    [upgradableMachines, runtimeUpdateStates],
  )
  const showUpdateAll = batchUpdates.targets.length > 0 || batchUpdates.inFlightCount > 0
  const batchUpdating = batchUpdates.targets.length === 0 && batchUpdates.inFlightCount > 0

  const hasOffline = affected.length > 0
  const hasCliUpdates = upgradableCount > 0

  if (!enabled || (!hasOffline && !hasCliUpdates)) return null

  const offlineCount = affected.length
  const badgeCount = hasOffline ? offlineCount : upgradableCount
  const label = hasOffline
    ? offlineCount === 1
      ? "1 offline machine with active bots"
      : `${offlineCount} offline machines with active bots`
    : formatCliUpdateAlertLabel(upgradableCount)

  const handleOpenMachines = () => {
    setOpen(false)
    clearCompletedUpdates()
    onOpenMachines?.()
  }

  return (
    <Popover
      open={open}
      onOpenChange={(next) => {
        setOpen(next)
        if (next) setTooltipOpen(false)
        else clearCompletedUpdates()
      }}
    >
      <Tooltip
        open={open ? false : tooltipOpen}
        onOpenChange={(next) => {
          if (!open) setTooltipOpen(next)
        }}
      >
        <TooltipTrigger
          render={(
            <div className="relative flex w-full justify-center">
              <PopoverTrigger
                render={(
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
                      className={
                        hasOffline
                          ? "pointer-events-none absolute -top-1 -right-1 grid min-w-4 place-items-center rounded-full bg-foreground px-1 text-xs font-bold leading-4 text-background ring-2 ring-background"
                          : "pointer-events-none absolute -top-1 -right-1 grid min-w-4 place-items-center rounded-full bg-warning px-1 text-xs font-bold leading-4 text-background ring-2 ring-background"
                      }
                    >
                      {badgeCount > 9 ? "9+" : badgeCount}
                    </span>
                  </button>
                )}
              />
            </div>
          )}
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
              <span className="truncate text-xs font-semibold text-foreground">
                Offline machines
              </span>
            </div>
            <span className="shrink-0 rounded-full bg-destructive/15 px-2 py-0.5 text-xs font-medium text-destructive">
              {offlineCount} offline
            </span>
          </div>
        ) : (
          <RailRuntimeUpdatesHeader
            totalCount={upgradableCount}
            onOpenMachines={handleOpenMachines}
          />
        )}

        <ScrollArea className="max-h-72">
          {hasOffline ? (
            <div className="divide-y divide-border/50 p-1.5">
              {affected.map(({ machine, activeBotCount }) => {
                const name = machineName(machine)
                const seenLabel = machine.lastSeenAt
                  ? `Last seen ${timeAgo(machine.lastSeenAt)}`
                  : "Not connected yet"
                return (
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
                          {name}
                        </span>
                        <span className="shrink-0 text-xs text-muted-foreground">
                          {seenLabel}
                        </span>
                      </div>
                      <p className="mt-0.5 truncate text-xs text-muted-foreground">
                        {formatOfflineBotCount(activeBotCount)}
                      </p>
                    </div>
                  </button>
                )
              })}
            </div>
          ) : null}

          {hasCliUpdates ? (
            <RailRuntimeUpdatesSection
              entries={upgradableMachines}
              totalCount={upgradableCount}
              updateStates={runtimeUpdateStates}
              onTriggerUpdate={triggerUpdate}
              showHeader={hasOffline}
              withTopDivider={hasOffline}
            />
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
                onClick={() => void triggerAllUpdates(batchUpdates.targets)}
                className={
                  hasOffline
                    ? "min-w-0 flex-1 gap-1.5 whitespace-nowrap"
                    : "w-full gap-1.5 whitespace-nowrap"
                }
              >
                {batchUpdating ? (
                  <Loader2 className="size-3.5 shrink-0 animate-spin" aria-hidden />
                ) : (
                  <ArrowUp className="size-3.5 shrink-0" aria-hidden />
                )}
                <span>
                  {batchUpdating
                    ? "Updating…"
                    : batchUpdates.targets.length > 1
                      ? `Update all (${batchUpdates.targets.length})`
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
