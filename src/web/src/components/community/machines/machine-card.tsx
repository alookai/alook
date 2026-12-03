"use client"

import { PresenceStatus } from "../presence-status"
import type { ReactNode } from "react"
import { Monitor, MoreVertical } from "@/components/icons/lucide";
import type { MachineSummary } from "@/hooks/community/use-machines"
import { isPresenceOnline } from "@ameyateams/shared"
import { Card } from "@/components/ui/card"
import { Button } from "@/components/ui/button"
import { Tooltip, TooltipTrigger, TooltipContent } from "@/components/ui/tooltip"
import {
  DropdownMenu,
  DropdownMenuTrigger,
  DropdownMenuContent,
  DropdownMenuItem,
} from "@/components/ui/dropdown-menu"
import { machineName } from "@/lib/community/machine-name"
import { formatLastSeen, MACHINE_PRESENCE_LABEL, machinePresence, useNow } from "@/lib/community/machine-presence"
import { tid } from "@/lib/community/testids"
import { MachineRuntimes } from "./machine-runtimes"
import { PairedFrom } from "./machine-identity"

const MACHINE_CLOCK_TICK_MS = 5_000

export function MachineCardFrame({ children }: { children: ReactNode }) {
  return <Card data-shell="jewel-case" className="flex flex-col gap-3 p-4">{children}</Card>
}

export function MachineCard({
  machine,
  onDelete,
  onReconnect,
  onRename,
  onUpdate,
  onStop,
  stopping = false,
  onRefresh,
  refreshing = false,
}: {
  machine: MachineSummary
  onDelete: () => void
  onReconnect: () => void
  onRename?: () => void
  onUpdate?: () => void
  onStop?: () => void
  stopping?: boolean
  onRefresh?: () => void
  refreshing?: boolean
}) {
  const isOnline = isPresenceOnline(machine.status)
  const showHostname = Boolean(machine.hostname) && machineName(machine) !== machine.hostname
  const now = useNow(MACHINE_CLOCK_TICK_MS)
  const presence = machinePresence(machine.status, machine.lastSeenAt, now)
  const lastSeenLabel = machine.lastSeenAt === undefined ? "Last seen unknown" : machine.lastSeenAt ? `Last seen · ${formatLastSeen(machine.lastSeenAt, now)}` : "Never seen"
  return (
    <MachineCardFrame>
      <div className="flex items-start justify-between gap-3">
        <div className="flex min-w-0 flex-1 items-start gap-3">
          <div className="grid size-10 shrink-0 place-items-center rounded-md bg-primary-tint text-primary">
            <Monitor className="size-5" />
          </div>
          <div className="flex min-w-0 flex-1 flex-col gap-1">
            <div className="flex min-w-0 items-center gap-2">
              <span className="truncate text-[15px] font-medium text-foreground">
                {machineName(machine)}
              </span>
              <PresenceStatus online={presence === "online"} known={presence !== "unknown"} stale={presence === "stale"} label={MACHINE_PRESENCE_LABEL[presence]} />
            </div>
            <span className="truncate text-xs text-muted-foreground">
              {[showHostname ? machine.hostname : "", machine.platform, machine.arch].filter(Boolean).join(" · ")}
              {machine.daemonVersion ? ` · v${machine.daemonVersion}` : ""}
              {(machine.platform || machine.arch || machine.daemonVersion) ? " · " : ""}
              <Tooltip>
                <TooltipTrigger render={<span className="text-xs text-muted-foreground" />}>
                  {lastSeenLabel}
                </TooltipTrigger>
                <TooltipContent side="bottom" sideOffset={4}>
                  {machine.lastSeenAt ?? "—"}
                </TooltipContent>
              </Tooltip>
            </span>
            {machine.workingDirectory ? <PairedFrom path={machine.workingDirectory} /> : null}
            {machine.description ? (
              <p className="truncate text-sm text-muted-foreground" title={machine.description}>{machine.description}</p>
            ) : null}
            <MachineRuntimes runtimes={machine.availableRuntimes} />
            {machine.lastRuntimeError && (
              <div className="mt-2 rounded-md border border-destructive/20 bg-destructive/5 p-2 text-xs text-destructive">
                <span className="font-medium">Runtime not available</span>
                <span className="ml-1 text-destructive/80">
                  — requested {machine.lastRuntimeError.requested || "runtime"}, installed:{" "}
                  {machine.lastRuntimeError.available.length > 0
                    ? machine.lastRuntimeError.available.join(", ")
                    : "none"}
                </span>
              </div>
            )}
          </div>
        </div>
        <DropdownMenu>
          <DropdownMenuTrigger
            render={
              <Button
                variant="ghost"
                size="icon"
                aria-label="Machine actions"
                data-testid={tid.machineActions(machine.id)}
                className="grid size-11 place-items-center rounded-md text-muted-foreground hover:bg-accent hover:text-foreground sm:size-8"
              >
                <MoreVertical className="size-4" />
              </Button>
            }
          />
          <DropdownMenuContent align="end">
            {onRefresh && (isOnline || refreshing) && (
              <DropdownMenuItem
                data-testid={tid.machineRefresh(machine.id)}
                onClick={onRefresh}
                disabled={refreshing || stopping}
              >
                {refreshing ? "Sending refresh…" : "Refresh…"}
              </DropdownMenuItem>
            )}
            {onUpdate && (
              <DropdownMenuItem
                data-testid={tid.machineUpdate(machine.id)}
                onClick={onUpdate}
                disabled={refreshing}
              >
                Update daemon…
              </DropdownMenuItem>
            )}
            {isOnline && onStop && (
              <DropdownMenuItem data-testid={tid.machineStop(machine.id)} onClick={onStop} disabled={stopping || refreshing}>
                {stopping ? "Sending stop…" : "Stop"}
              </DropdownMenuItem>
            )}
            {onRename && (
              <DropdownMenuItem data-testid={tid.machineRename(machine.id)} onClick={onRename}>
                Rename…
              </DropdownMenuItem>
            )}
            <DropdownMenuItem onClick={onReconnect} disabled={refreshing}>
              Reconnect…
            </DropdownMenuItem>
            <DropdownMenuItem onClick={onDelete} disabled={refreshing} className="text-destructive">
              Delete
            </DropdownMenuItem>
          </DropdownMenuContent>
        </DropdownMenu>
      </div>
      {!isOnline && !refreshing && (
        <div className="flex justify-end">
          <Button
            variant="secondary"
            size="sm"
            data-onboarding-target="reconnect-machine"
            data-onboarding-id={machine.id}
            onClick={onReconnect}
          >
            Reconnect
          </Button>
        </div>
      )}
    </MachineCardFrame>
  )
}
