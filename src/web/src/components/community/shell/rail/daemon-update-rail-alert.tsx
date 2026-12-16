"use client"

import { CircleAlert, Download, LoaderCircle } from "@/components/icons/lucide"
import { Button } from "@/components/ui/button"
import { Popover, PopoverContent, PopoverTrigger } from "@/components/ui/popover"
import { Tooltip, TooltipContent, TooltipTrigger } from "@/components/ui/tooltip"
import type { MachineSummary } from "@/hooks/community/use-machines"
import { tid } from "@/lib/community/testids"
import { cn } from "@/lib/utils"
import type { UserBarUpdateState } from "../user-bar/user-bar-extension-state"

export function DaemonUpdatePanel({
  update,
  eligibleMachines,
  onRequestUpdate,
}: {
  update: UserBarUpdateState
  eligibleMachines: readonly MachineSummary[]
  onRequestUpdate: () => void
}) {
  const accepted = new Set(update.acceptedMachineIds)
  const pending = new Set(update.pendingMachineIds)
  const updatingCount = update.targetMachineIds.filter((machineId) => (
    accepted.has(machineId) || pending.has(machineId)
  )).length
  const retryCount = update.failedMachineIds.length
  const initialCount = update.targetMachineIds.length
  const activeCount = updatingCount || initialCount
  const unavailable = new Set([
    ...update.acceptedMachineIds,
    ...update.failedMachineIds,
    ...update.pendingMachineIds,
  ])
  const availableCount = update.targetMachineIds.filter((machineId) => (
    !unavailable.has(machineId)
  )).length
  const updating = update.phase === "updating" || update.pendingMachineIds.length > 0
  const retry = update.phase === "retry"
  const description = retry
    ? updatingCount > 0
      ? `${updatingCount} ${updatingCount === 1 ? "machine is" : "machines are"} updating. ${retryCount} ${retryCount === 1 ? "update" : "updates"} didn’t start.`
      : `${retryCount} ${retryCount === 1 ? "update" : "updates"} didn’t start.`
    : updating
      ? availableCount > 0
        ? `${updatingCount} ${updatingCount === 1 ? "machine is" : "machines are"} updating. ${availableCount} ${availableCount === 1 ? "machine is" : "machines are"} ready to update.`
        : `${activeCount} ${activeCount === 1 ? "machine is" : "machines are"} updating. This notice will disappear once finished.`
      : initialCount === 1
        ? "Update the connector on your machine to get the latest improvements."
        : "Update the connector on your machines to get the latest improvements."
  const Icon = retry ? CircleAlert : updating ? LoaderCircle : Download

  return (
    <div data-testid={tid.daemonUpdateNotice} className="flex flex-col gap-4 p-4">
      <div className="flex items-start gap-3">
        <div
          className={cn(
            "grid size-8 shrink-0 place-items-center rounded-lg",
            retry
              ? "bg-warning/15 text-warning"
              : "bg-secondary text-secondary-foreground",
          )}
        >
          <Icon
            className={cn("size-4", updating && "animate-spin motion-reduce:animate-none")}
            aria-hidden
          />
        </div>
        <div className="min-w-0">
          <h2 className="text-sm font-semibold leading-snug text-foreground">
            {retry ? "Connector update needs attention" : updating ? "Updating connectors" : "Connector update available"}
          </h2>
          <p className="mt-1 text-xs leading-relaxed text-muted-foreground">{description}</p>
          {eligibleMachines.length > 0 && (
            <p className="mt-2 truncate text-xs text-muted-foreground">
              {eligibleMachines.map((machine) => machine.displayName || machine.hostname).join(", ")}
            </p>
          )}
        </div>
      </div>
      {(!updating || retry || availableCount > 0) && (
        <Button
          type="button"
          size="sm"
          data-testid={tid.daemonUpdateAction}
          className="self-end px-3"
          onClick={onRequestUpdate}
        >
          {retry ? "Retry" : "Update"}
        </Button>
      )}
    </div>
  )
}

export function DaemonUpdateRailAlert({
  update,
  eligibleMachines,
  open,
  onOpenChange,
  onRequestUpdate,
}: {
  update: UserBarUpdateState | null
  eligibleMachines: readonly MachineSummary[]
  open: boolean
  onOpenChange: (open: boolean) => void
  onRequestUpdate: () => void
}) {
  if (!update) return null

  const retry = update.phase === "retry"
  const updating = update.phase === "updating" || update.pendingMachineIds.length > 0
  const label = retry
    ? "Retry machine update"
    : updating
      ? "Machine update in progress"
      : "Open machine update"
  const Icon = retry ? CircleAlert : updating ? LoaderCircle : Download

  return (
    <Popover open={open} onOpenChange={onOpenChange}>
      <Tooltip open={open ? false : undefined}>
        <TooltipTrigger
          render={(
            <div className="relative flex w-full justify-center">
              <PopoverTrigger
                render={(
                  <button
                    type="button"
                    data-testid={tid.daemonUpdateBadge}
                    data-update-phase={update.phase}
                    aria-label={label}
                    className={cn(
                      "relative grid size-10 shrink-0 place-items-center rounded-full shadow-md transition-colors duration-150 hover:rounded-2xl focus-visible:ring-2 focus-visible:ring-ring focus-visible:outline-none",
                      retry
                        ? "bg-warning text-background ring-2 ring-warning/30 hover:bg-warning/90 hover:ring-warning/50"
                        : "bg-secondary text-secondary-foreground ring-2 ring-border/60 hover:bg-accent hover:text-foreground",
                    )}
                  >
                    <Icon
                      size={18}
                      className={cn("shrink-0", updating && "animate-spin motion-reduce:animate-none")}
                      aria-hidden
                    />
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
        data-testid={tid.serverRailDaemonUpdatePopover}
        className="w-72 p-0"
      >
        <DaemonUpdatePanel
          update={update}
          eligibleMachines={eligibleMachines}
          onRequestUpdate={onRequestUpdate}
        />
      </PopoverContent>
    </Popover>
  )
}
