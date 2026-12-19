"use client"

import { useState } from "react"
import { isPresenceOnline } from "@alook/shared"
import { CircleAlert, Download, LoaderCircle } from "@/components/icons/lucide"
import { Button } from "@/components/ui/button"
import { Popover, PopoverContent, PopoverTrigger } from "@/components/ui/popover"
import { Tooltip, TooltipContent, TooltipTrigger } from "@/components/ui/tooltip"
import type { MachineSummary } from "@/hooks/community/use-machines"
import { useIsMobile } from "@/hooks/use-mobile"
import { reloadForLatestDocument } from "@/lib/business-schema-lifecycle"
import { tid } from "@/lib/community/testids"
import { cn } from "@/lib/utils"
import type { UserBarUpdateState } from "../user-bar/user-bar-extension-state"

function updateDisplay(update: UserBarUpdateState) {
  const retry = update.phase === "retry"
  const updating = update.phase === "updating" || update.pendingMachineIds.length > 0
  return { retry, updating, Icon: retry ? CircleAlert : updating ? LoaderCircle : Download }
}

const plural = (n: number, one: string, many: string) => `${n} ${n === 1 ? one : many}`

export function DaemonUpdatePanel({
  update, eligibleMachines, onRequestUpdate,
}: {
  update: UserBarUpdateState
  eligibleMachines: readonly MachineSummary[]
  onRequestUpdate: () => void
}) {
  let updatingCount = 0
  let availableCount = 0
  let hasOnlineAvailable = false
  for (const id of update.targetMachineIds) {
    if (update.acceptedMachineIds.includes(id) || update.pendingMachineIds.includes(id)) updatingCount++
    else if (!update.failedMachineIds.includes(id)) {
      availableCount++
      if (!hasOnlineAvailable) {
        const machine = eligibleMachines.find((item) => item.id === id)
        if (machine && isPresenceOnline(machine.status)) hasOnlineAvailable = true
      }
    }
  }
  const retryCount = update.failedMachineIds.length
  const initialCount = update.targetMachineIds.length
  const { retry, updating, Icon } = updateDisplay(update)
  const allFailedOffline = retry && retryCount > 0 && update.failedMachineIds.every((id) => {
    const machine = eligibleMachines.find((item) => item.id === id)
    return Boolean(machine && !isPresenceOnline(machine.status))
  })
  const retryReason = retry
    ? update.failedMachineIds
      .map((id) => update.failureReasons?.[id])
      .find((value): value is string => Boolean(value))
    : undefined
  const offlineSuffix = allFailedOffline
    ? retryCount === 1 ? "Machine is offline." : "Machines are offline."
    : undefined
  const baseRetryCopy = retryReason ?? `${plural(retryCount, "update", "updates")} didn’t start.`
  const retryCopy = offlineSuffix ? `${baseRetryCopy} ${offlineSuffix}` : baseRetryCopy
  const description = retry
    ? updatingCount > 0
      ? `${plural(updatingCount, "machine is", "machines are")} updating. ${retryCopy}`
      : retryCopy
    : updating
      ? availableCount > 0
        ? `${plural(updatingCount, "machine is", "machines are")} updating. ${plural(availableCount, "machine is", "machines are")} ready to update.`
        : `${plural(updatingCount || initialCount, "machine is", "machines are")} updating. This notice will disappear once finished.`
      : `Update the connector on your ${initialCount === 1 ? "machine" : "machines"} to get the latest improvements.`

  return (
    <div data-testid={tid.daemonUpdateNotice} className="flex flex-col gap-4 p-4">
      <div className="flex items-start gap-3">
        <div className={cn("grid size-8 shrink-0 place-items-center rounded-lg", retry ? "bg-warning/15 text-warning" : "bg-secondary text-secondary-foreground")}>
          <Icon className={cn("size-4", updating && "animate-spin motion-reduce:animate-none")} aria-hidden />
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
          disabled={allFailedOffline && !hasOnlineAvailable}
          onClick={onRequestUpdate}
        >
          {retry && !(allFailedOffline && hasOnlineAvailable) ? "Retry" : "Update"}
        </Button>
      )}
    </div>
  )
}

function AppUpdatePanel() {
  const [reloading, setReloading] = useState(false)
  const handleClick = () => {
    if (reloading) return
    setReloading(true)
    void Promise.resolve()
      .then(() => reloadForLatestDocument())
      .then((result) => {
        if (result === false) setReloading(false)
      })
      .catch(() => {
        setReloading(false)
      })
  }
  return (
    <div className="flex flex-col gap-4 p-4">
      <div className="flex items-start gap-3">
        <div className="grid size-8 shrink-0 place-items-center rounded-lg bg-secondary text-secondary-foreground">
          <Download className="size-4" aria-hidden />
        </div>
        <div className="min-w-0">
          <h2 className="text-sm font-semibold leading-snug text-foreground">App update available</h2>
          <p className="mt-1 text-xs leading-relaxed text-muted-foreground">
            Reload Alook to apply the latest improvements.
          </p>
        </div>
      </div>
      <Button type="button" size="sm" className="self-end px-3" disabled={reloading} onClick={handleClick}>
        {reloading ? "Reloading…" : "Reload"}
      </Button>
    </div>
  )
}

export function DaemonUpdateRailAlert({
  update, eligibleMachines, open, onOpenChange, onRequestUpdate, hasDocumentUpdate = false,
}: {
  update: UserBarUpdateState | null
  eligibleMachines: readonly MachineSummary[]
  open: boolean
  onOpenChange: (open: boolean) => void
  onRequestUpdate: () => void
  hasDocumentUpdate?: boolean
}) {
  const isMobile = useIsMobile()
  if (!update && !hasDocumentUpdate) return null

  const { retry, updating, Icon } = update
    ? updateDisplay(update)
    : { retry: false, updating: false, Icon: Download }
  const label = update && hasDocumentUpdate
    ? retry
      ? "Retry machine update · App update available"
      : updating
        ? "Machine update in progress · App update available"
        : "App & machine update available"
    : update
      ? retry ? "Retry machine update" : updating ? "Machine update in progress" : "Open machine update"
      : "App update available"

  return (
    <Popover open={open} onOpenChange={onOpenChange} modal={false} dismissOutside={isMobile}>
      <Tooltip disabled={open}>
        <TooltipTrigger
          render={(
            <div className="relative flex w-full justify-center">
              <PopoverTrigger
                render={(
                  <button
                    type="button"
                    data-testid={tid.daemonUpdateBadge}
                    data-update-phase={update?.phase ?? "app-update"}
                    aria-label={label}
                    className={cn(
                      "relative grid size-11 shrink-0 place-items-center rounded-full shadow-md transition-colors duration-150 hover:rounded-2xl focus-visible:ring-2 focus-visible:ring-ring focus-visible:outline-none sm:size-10",
                      retry
                        ? "bg-warning text-background ring-2 ring-warning/30 hover:bg-warning/90 hover:ring-warning/50"
                        : "bg-secondary text-secondary-foreground ring-2 ring-border/60 hover:bg-accent hover:text-foreground",
                    )}
                  >
                    <Icon size={18} className={cn("shrink-0", updating && "animate-spin motion-reduce:animate-none")} aria-hidden />
                  </button>
                )}
              />
            </div>
          )}
        />
        <TooltipContent side="right" sideOffset={8}>{label}</TooltipContent>
      </Tooltip>
      <PopoverContent
        side={isMobile ? "top" : "right"}
        align={isMobile ? "start" : "end"}
        alignOffset={isMobile ? 6 : undefined}
        sideOffset={10}
        initialFocus={(openType) => openType === "keyboard"}
        finalFocus={false}
        data-testid={tid.serverRailDaemonUpdatePopover}
        className="w-[calc(100vw-1.5rem)] max-w-80 p-0 sm:w-72"
      >
        {hasDocumentUpdate && <AppUpdatePanel />}
        {update && (
          <div className={hasDocumentUpdate ? "border-t border-border" : undefined}>
            <DaemonUpdatePanel update={update} eligibleMachines={eligibleMachines} onRequestUpdate={onRequestUpdate} />
          </div>
        )}
      </PopoverContent>
    </Popover>
  )
}
