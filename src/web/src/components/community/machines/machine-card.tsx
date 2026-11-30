"use client"

import { PresenceStatus } from "../presence-status"
import { useMemo, type ReactNode } from "react"
import { Monitor, MoreVertical } from "@/components/icons/lucide";
import type { MachineSummary } from "@/hooks/community/use-machines"
import { isPresenceOnline } from "@alook/shared"
import { Card } from "@/components/ui/card"
import { Button } from "@/components/ui/button"
import { Tooltip, TooltipTrigger, TooltipContent } from "@/components/ui/tooltip"
import {
  DropdownMenu,
  DropdownMenuTrigger,
  DropdownMenuContent,
  DropdownMenuItem,
} from "@/components/ui/dropdown-menu"
import { timeAgo } from "@/lib/time"
import { machineName } from "@/lib/community/machine-name"
import { tid } from "@/lib/community/testids"
import { MachineRuntimes } from "./machine-runtimes"

export function MachineCardFrame({ children }: { children: ReactNode }) {
  return <Card data-shell="jewel-case" className="flex flex-col gap-3 p-4">{children}</Card>
}

function formatMachinePlatform(platform?: string | null, arch?: string | null): string {
  const os = platform === "darwin" ? "macOS" : platform === "win32" ? "Windows" : platform === "linux" ? "Linux" : platform || ""
  const cpu = platform === "darwin" && arch === "arm64" ? "Apple Silicon" : arch === "x64" ? "Intel / x64" : arch || ""
  return [os, cpu].filter(Boolean).join(" · ")
}

export function MachineCard({
  machine,
  onDelete,
  onReconnect,
  onUpdate,
  onStop,
  stopping = false,
  onRefresh,
  refreshing = false,
}: {
  machine: MachineSummary
  onDelete: () => void
  onReconnect: () => void
  onUpdate?: () => void
  onStop?: () => void
  stopping?: boolean
  onRefresh?: () => void
  refreshing?: boolean
}) {
  const isOnline = isPresenceOnline(machine.status)
  const lastSeenLabel = useMemo(
    () => machine.lastSeenAt === undefined ? "Checking last seen…" : machine.lastSeenAt ? `Last seen · ${timeAgo(machine.lastSeenAt)}` : "Not connected yet",
    [machine.lastSeenAt]
  )
  const platformLabel = formatMachinePlatform(machine.platform, machine.arch)
  return (
    <MachineCardFrame>
      <div className="flex items-start justify-between gap-3">
        <div className="flex min-w-0 flex-1 items-start gap-3">
          <div className="grid size-10 shrink-0 place-items-center rounded-xl bg-secondary text-muted-foreground">
            <Monitor className="size-5" />
          </div>
          <div className="flex min-w-0 flex-1 flex-col gap-1">
            <div className="flex min-w-0 items-center gap-2">
              <span className="truncate text-[15px] font-medium text-foreground">
                {machineName(machine)}
              </span>
              <PresenceStatus online={isOnline} known={machine.status !== undefined} label={machine.status === undefined ? "Checking…" : isOnline ? "Online" : "Offline"} />
            </div>
            <span className="truncate text-xs text-muted-foreground">
              {platformLabel}
              {machine.daemonVersion ? `${platformLabel ? " · " : ""}v${machine.daemonVersion}` : ""}
              {(platformLabel || machine.daemonVersion) ? " · " : ""}
              <Tooltip>
                <TooltipTrigger render={<span className="text-xs text-muted-foreground" />}>
                  {lastSeenLabel}
                </TooltipTrigger>
                <TooltipContent side="bottom" sideOffset={4}>
                  {machine.lastSeenAt ? new Date(machine.lastSeenAt).toLocaleString() : "—"}
                </TooltipContent>
              </Tooltip>
            </span>
            <MachineRuntimes runtimes={machine.availableRuntimes} />
            {machine.lastRuntimeError && (
              <div className="mt-2 rounded-md border border-destructive/20 bg-destructive/5 p-2 text-xs text-destructive">
                <span className="font-medium">AI agent not ready</span>
                <span className="ml-1 text-destructive/80">
                  — needed {machine.lastRuntimeError.requested || "an AI agent"}, found:{" "}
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
                aria-label="Computer actions"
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
                {refreshing ? "Restarting…" : "Restart & reload…"}
              </DropdownMenuItem>
            )}
            {onUpdate && (
              <DropdownMenuItem
                data-testid={tid.machineUpdate(machine.id)}
                onClick={onUpdate}
                disabled={refreshing}
              >
                Install update…
              </DropdownMenuItem>
            )}
            {isOnline && onStop && (
              <DropdownMenuItem data-testid={tid.machineStop(machine.id)} onClick={onStop} disabled={stopping || refreshing}>
                {stopping ? "Disconnecting…" : "Disconnect…"}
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
