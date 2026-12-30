"use client"

import { useState } from "react"
import {
  community_shell_rail_offline_machines_open,
} from "#paraglide/messages/community_shell_rail_offline_machines_open"
import {
  community_shell_rail_offline_machines_title,
} from "#paraglide/messages/community_shell_rail_offline_machines_title"
import { ArrowRight, Monitor, TriangleAlertIcon } from "@/components/icons/lucide"
import { Button } from "@/components/ui/button"
import { Popover, PopoverContent, PopoverTrigger } from "@/components/ui/popover"
import { ScrollArea } from "@/components/ui/scroll-area"
import { Tooltip, TooltipContent, TooltipTrigger } from "@/components/ui/tooltip"
import { useOfflineMachinesWithActiveBots } from "@/hooks/community/use-offline-machines-with-active-bots"
import { useOptionalCommunityDbRegistry } from "@/lib/community-db/projections"
import { machineName } from "@/lib/community/bots/machine-name"
import { tid } from "@/lib/community/testids"
import { timeAgo } from "@/lib/time"
import { useCommunityPreviewNavigation } from "../community-preview-navigation"
import { useHydratedClient } from "@/hooks/use-hydrated-client"

function formatOfflineBotCount(count: number): string {
  return count === 1 ? "1 bot offline" : `${count} bots offline`
}

export function OfflineMachineRailAlert({
  onOpenMachines,
  onPopoverOpen,
}: {
  onOpenMachines?: () => void
  onPopoverOpen?: () => void
}) {
  const isPreview = useCommunityPreviewNavigation()
  const hydratedClient = useHydratedClient()
  const registry = useOptionalCommunityDbRegistry()
  const enabled = !isPreview && hydratedClient && Boolean(registry)
  const [open, setOpen] = useState(false)

  const affected = useOfflineMachinesWithActiveBots(enabled)

  if (!enabled || affected.length === 0) return null

  const count = affected.length
  const label = count === 1
    ? "1 offline machine (bots offline)"
    : `${count} offline machines (bots offline)`

  const handleOpenMachines = () => {
    setOpen(false)
    onOpenMachines?.()
  }

  const handleOpenChange = (next: boolean) => {
    setOpen(next)
    if (next) onPopoverOpen?.()
  }

  return (
    <Popover open={open} onOpenChange={handleOpenChange}>
      <Tooltip open={open ? false : undefined}>
        <TooltipTrigger
          render={(
            <div className="relative flex w-full justify-center">
              <PopoverTrigger
                render={(
                  <button
                    type="button"
                    data-testid={tid.serverRailOfflineMachines}
                    aria-label={label}
                    className="relative grid size-10 shrink-0 place-items-center rounded-full bg-destructive text-background shadow-md ring-2 ring-destructive/30 transition-colors duration-150 hover:rounded-2xl hover:bg-destructive/90 hover:ring-destructive/50 focus-visible:ring-2 focus-visible:ring-ring focus-visible:outline-none"
                  >
                    <TriangleAlertIcon size={20} className="shrink-0" />
                    <span
                      aria-hidden
                      className="pointer-events-none absolute -top-1 -right-1 grid min-w-4 place-items-center rounded-full bg-foreground px-1 text-xs font-bold leading-4 tabular-nums text-background ring-2 ring-background"
                    >
                      {count > 9 ? "9+" : count}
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
        data-testid={tid.serverRailOfflineMachinesPopover}
        className="flex w-72 flex-col gap-2.5 p-3"
      >
        <div className="flex items-center justify-between gap-2">
          <div className="flex min-w-0 items-center gap-2">
            <span className="grid size-6 shrink-0 place-items-center rounded-md bg-destructive/15 text-destructive">
              <TriangleAlertIcon size={14} />
            </span>
            <span className="truncate text-xs font-semibold leading-snug text-foreground">
              {community_shell_rail_offline_machines_title()}
            </span>
          </div>
          <span className="shrink-0 rounded-full bg-destructive/15 px-2 py-0.5 text-xs font-medium tabular-nums text-destructive">
            {count} offline
          </span>
        </div>

        <ScrollArea className="-mx-1.5 max-h-60">
          <div className="flex flex-col gap-1 px-1.5">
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
                  className="flex w-full items-start gap-2.5 rounded-lg px-2 py-2 text-left transition-colors hover:bg-accent/70 focus-visible:ring-2 focus-visible:ring-ring focus-visible:outline-none"
                >
                  <Monitor size={15} className="mt-0.5 shrink-0 text-destructive" />
                  <div className="min-w-0 flex-1">
                    <div className="flex items-baseline justify-between gap-2">
                      <span className="truncate text-sm font-medium leading-snug text-foreground">
                        {name}
                      </span>
                      <span className="shrink-0 text-xs tabular-nums text-muted-foreground">
                        {seenLabel}
                      </span>
                    </div>
                    <p className="mt-0.5 truncate text-xs leading-snug tabular-nums text-muted-foreground">
                      {formatOfflineBotCount(activeBotCount)}
                    </p>
                  </div>
                </button>
              )
            })}
          </div>
        </ScrollArea>

        <div>
          <Button
            type="button"
            variant="secondary"
            size="sm"
            data-testid={tid.serverRailOfflineMachinesOpen}
            onClick={handleOpenMachines}
            className="w-full justify-between"
          >
            <span>{community_shell_rail_offline_machines_open()}</span>
            <ArrowRight size={14} />
          </Button>
        </div>
      </PopoverContent>
    </Popover>
  )
}
