"use client"

import { isPresenceOnline } from "@alook/shared"
import * as m from "#paraglide/messages"
import { CircleAlert, Download, LoaderCircle, Monitor } from "@/components/icons/lucide"
import { Button } from "@/components/ui/button"
import { Popover, PopoverContent, PopoverTrigger } from "@/components/ui/popover"
import { ScrollArea } from "@/components/ui/scroll-area"
import { Tooltip, TooltipContent, TooltipTrigger } from "@/components/ui/tooltip"
import type { MachineSummary } from "@/hooks/community/use-machines"
import { useIsMobile } from "@/hooks/use-mobile"
import { tid } from "@/lib/community/testids"
import { cn } from "@/lib/utils"
import type { UserBarUpdateState } from "../user-bar/user-bar-extension-state"
import { useRailLowerMenuOpen } from "./rail-status-dock"

function updateDisplay(update: UserBarUpdateState) {
  const retry = update.phase === "retry"
  const updating = update.phase === "updating" || update.pendingMachineIds.length > 0
  return { retry, updating, Icon: retry ? CircleAlert : updating ? LoaderCircle : Download }
}

const isOffline = (machine: MachineSummary) => !isPresenceOnline(machine.status)

type MachineUpdateRowStatus = "updating" | "failed" | "offline" | "ready"

function resolveMachineRowStatus(
  machine: MachineSummary,
  update: UserBarUpdateState,
): MachineUpdateRowStatus {
  if (update.acceptedMachineIds.includes(machine.id) || update.pendingMachineIds.includes(machine.id)) {
    return "updating"
  }
  if (update.failedMachineIds.includes(machine.id)) {
    return isPresenceOnline(machine.status) ? "failed" : "offline"
  }
  return "ready"
}

function MachineRowStatus({ status }: { status: MachineUpdateRowStatus }) {
  if (status === "updating") {
    return (
      <span
        data-slot="daemon-update-machine-status"
        className="flex shrink-0 items-center gap-1 text-xs font-medium text-primary"
      >
        <LoaderCircle
          size={12}
          isAnimated={false}
          className="size-3 shrink-0 animate-spin motion-reduce:animate-none"
          aria-hidden
        />
        <span>{m.community_shell_daemon_update_status_updating()}</span>
      </span>
    )
  }
  if (status === "failed" || status === "offline") {
    return (
      <span
        data-slot="daemon-update-machine-status"
        className="flex shrink-0 items-center gap-1 text-xs font-medium text-warning"
      >
        <CircleAlert size={12} isAnimated={false} className="size-3 shrink-0" aria-hidden />
        <span>
          {status === "offline"
            ? m.community_shell_daemon_update_status_offline()
            : m.community_shell_daemon_update_status_failed()}
        </span>
      </span>
    )
  }
  return (
    <span
      data-slot="daemon-update-machine-status"
      className="flex shrink-0 items-center gap-1.5 text-xs font-medium text-muted-foreground"
    >
      <span className="size-1.5 shrink-0 rounded-full bg-primary" aria-hidden />
      <span>{m.community_shell_daemon_update_status_ready()}</span>
    </span>
  )
}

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
    if (update.acceptedMachineIds.includes(id) || update.pendingMachineIds.includes(id)) {
      updatingCount++
    } else if (!update.failedMachineIds.includes(id)) {
      availableCount++
      if (!hasOnlineAvailable) {
        const machine = eligibleMachines.find((item) => item.id === id)
        if (machine && isPresenceOnline(machine.status)) hasOnlineAvailable = true
      }
    }
  }
  const retryCount = update.failedMachineIds.length
  const initialCount = update.targetMachineIds.length
  const { retry, updating } = updateDisplay(update)
  const allFailedOffline = retry && retryCount > 0 && update.failedMachineIds.every((id) => {
    const machine = eligibleMachines.find((item) => item.id === id)
    return Boolean(machine && isOffline(machine))
  })
  const eligibleIds = new Set(eligibleMachines.map((machine) => machine.id))
  const unshownRetryReason = retry
    ? update.failedMachineIds
      .filter((id) => !eligibleIds.has(id))
      .map((id) => update.failureReasons?.[id])
      .find((value): value is string => Boolean(value))
    : undefined
  const updatingCopy = (count: number) =>
    count === 1
      ? m.community_shell_daemon_update_count_updating_one({ count })
      : m.community_shell_daemon_update_count_updating_other({ count })
  const readyCopy = (count: number) =>
    count === 1
      ? m.community_shell_daemon_update_count_ready_one({ count })
      : m.community_shell_daemon_update_count_ready_other({ count })
  const retryCopy = unshownRetryReason ?? (
    allFailedOffline
      ? retryCount === 1
        ? m.community_shell_daemon_update_count_offline_one({ count: retryCount })
        : m.community_shell_daemon_update_count_offline_other({ count: retryCount })
      : retryCount === 1
        ? m.community_shell_daemon_update_count_failed_one({ count: retryCount })
        : m.community_shell_daemon_update_count_failed_other({ count: retryCount })
  )
  const description = retry
    ? updatingCount > 0
      ? m.community_shell_daemon_update_desc_updating_and_retry({
          updating: updatingCopy(updatingCount),
          retry: retryCopy,
        })
      : retryCopy
    : updating
      ? availableCount > 0
        ? m.community_shell_daemon_update_desc_updating_and_ready({
            updating: updatingCopy(updatingCount),
            ready: readyCopy(availableCount),
          })
        : (updatingCount || initialCount) === 1
          ? m.community_shell_daemon_update_desc_updating_one({ count: updatingCount || initialCount })
          : m.community_shell_daemon_update_desc_updating_other({ count: updatingCount || initialCount })
      : initialCount === 1
        ? m.community_shell_daemon_update_desc_available_one()
        : m.community_shell_daemon_update_desc_available_other()

  const machineRows = (
    <ul className="flex flex-col gap-1.5">
      {eligibleMachines.map((machine) => {
        const label = machine.displayName || machine.hostname
        const status = resolveMachineRowStatus(machine, update)
        const failureReason = status === "failed" || status === "offline"
          ? update.failureReasons?.[machine.id]
          : undefined
        return (
          <li
            key={machine.id}
            data-slot="daemon-update-machine-row"
            className="rounded-lg bg-muted/50 px-2 py-2 dark:bg-white/5"
          >
            <div className="flex items-center justify-between gap-2">
              <div className="flex min-w-0 items-center gap-1.5">
                <Monitor
                  size={14}
                  isAnimated={false}
                  className="size-3.5 shrink-0 text-muted-foreground"
                  aria-hidden
                />
                <span
                  data-slot="daemon-update-machine-name"
                  title={label}
                  className="truncate text-xs font-medium leading-snug text-foreground"
                >
                  {label}
                </span>
              </div>
              <MachineRowStatus status={status} />
            </div>
            {failureReason && (
              <p className="mt-1 text-xs leading-snug text-muted-foreground">
                {failureReason}
              </p>
            )}
          </li>
        )
      })}
    </ul>
  )

  return (
    <div data-testid={tid.daemonUpdateNotice} className="flex flex-col gap-3 p-4">
      <div data-slot="daemon-update-header" className="min-w-0">
        <h2 className="text-sm font-semibold leading-snug text-foreground">
          {retry
            ? m.community_shell_daemon_update_title_attention()
            : updating
              ? m.community_shell_daemon_update_title_updating()
              : m.community_shell_daemon_update_title_available()}
        </h2>
        <p className="mt-1 text-xs leading-relaxed text-muted-foreground">{description}</p>
      </div>
      {eligibleMachines.length > 0 && (
        eligibleMachines.length > 3
          ? (
            <ScrollArea className="max-h-48" viewportClassName="max-h-48">
              {machineRows}
            </ScrollArea>
          )
          : machineRows
      )}
      {(!updating || retry || availableCount > 0) && (
        <Button
          type="button"
          size="sm"
          data-testid={tid.daemonUpdateAction}
          className="self-end px-3"
          disabled={allFailedOffline && !hasOnlineAvailable}
          onClick={onRequestUpdate}
        >
          {retry && !(allFailedOffline && hasOnlineAvailable)
            ? m.common_action_retry()
            : m.community_shell_daemon_update_action()}
        </Button>
      )}
    </div>
  )
}

export function DaemonUpdateRailAlert({
  update, eligibleMachines, open, onOpenChange, onRequestUpdate,
}: {
  update: UserBarUpdateState | null
  eligibleMachines: readonly MachineSummary[]
  open: boolean
  onOpenChange: (open: boolean) => void
  onRequestUpdate: () => void
}) {
  const isMobile = useIsMobile()
  const menuOpen = useRailLowerMenuOpen()
  if (!update) return null

  const effectiveOpen = open && !menuOpen
  const handleOpenChange = (nextOpen: boolean) => {
    if (menuOpen && nextOpen) return
    onOpenChange(nextOpen)
  }
  const { retry, updating, Icon } = updateDisplay(update)
  const label = retry
    ? m.community_shell_rail_machine_update_retry()
    : updating
      ? m.community_shell_rail_machine_update_in_progress()
      : m.community_shell_rail_machine_update_open()

  return (
    <Popover
      open={effectiveOpen}
      onOpenChange={handleOpenChange}
      modal={false}
      dismissOutside={isMobile}
      keepOpenOnModalOverlay
    >
      <Tooltip disabled={effectiveOpen}>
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
        className="w-[calc(100vw-1.5rem)] max-w-80 p-0 sm:w-80"
      >
        <DaemonUpdatePanel update={update} eligibleMachines={eligibleMachines} onRequestUpdate={onRequestUpdate} />
      </PopoverContent>
    </Popover>
  )
}
