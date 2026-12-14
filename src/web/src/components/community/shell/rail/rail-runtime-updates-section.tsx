"use client"

import { ArrowUp, ArrowUpRight, Check, Loader2, Monitor } from "@/components/icons/lucide"
import { ProviderLogo } from "@/components/brand/provider-logo"
import { Button } from "@/components/ui/button"
import { Tooltip, TooltipContent, TooltipTrigger } from "@/components/ui/tooltip"
import { machineName } from "@/lib/community/bots/machine-name"
import { runtimeLabel } from "@/lib/community/bots/runtime-label"
import { formatRuntimeVersion } from "@/lib/community/bots/runtime-version"
import {
  getRuntimeUpdateEntry,
  type RuntimeUpdateStateMap,
  type RuntimeUpdateTarget,
  type UpgradableMachineRuntimes,
} from "@/lib/community/bots/runtime-updates"
import { tid } from "@/lib/community/testids"

function formatUpdateCountLabel(count: number): string {
  return count === 1 ? "1 update" : `${count} updates`
}

export function RailRuntimeUpdatesHeader({
  totalCount,
  withTopDivider = false,
  onOpenMachines,
}: {
  totalCount: number
  withTopDivider?: boolean
  onOpenMachines?: () => void
}) {
  return (
    <div
      className={`flex items-center justify-between gap-2 border-b border-border/70 px-3 py-2.5${withTopDivider ? " border-t border-border/70" : ""}`}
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
          {formatUpdateCountLabel(totalCount)}
        </span>
        {onOpenMachines ? (
          <Tooltip>
            <TooltipTrigger
              render={
                <Button
                  type="button"
                  variant="ghost"
                  size="icon-xs"
                  data-testid={tid.serverRailOfflineMachinesOpen}
                  aria-label="Open Machines"
                  onClick={onOpenMachines}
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
}

export function RailRuntimeUpdatesSection({
  entries,
  totalCount,
  updateStates,
  onTriggerUpdate,
  showHeader = true,
  withTopDivider = false,
}: {
  entries: readonly UpgradableMachineRuntimes[]
  totalCount: number
  updateStates: RuntimeUpdateStateMap
  onTriggerUpdate: (input: RuntimeUpdateTarget) => void | Promise<void>
  showHeader?: boolean
  withTopDivider?: boolean
}) {
  return (
    <div data-testid={tid.serverRailRuntimeUpdatesSection}>
      {showHeader ? (
        <RailRuntimeUpdatesHeader
          totalCount={totalCount}
          withTopDivider={withTopDivider}
        />
      ) : null}

      <div className="divide-y divide-border/50 p-2">
        {entries.map(({ machine, runtimes }) => (
          <div key={machine.id} className="py-1.5 first:pt-0 last:pb-0">
            <div className="mb-1 flex items-center gap-1.5 px-1">
              <Monitor size={13} className="shrink-0 text-muted-foreground" />
              <span className="truncate text-xs font-medium text-muted-foreground">
                {machineName(machine)}
              </span>
            </div>

            <div className="flex flex-col gap-1">
              {runtimes.map(({ runtime, latestVersion }) => {
                const state = getRuntimeUpdateEntry(updateStates, machine.id, runtime.id)
                const status = state?.status ?? "idle"
                const isBusy = status === "queued" || status === "updating"
                const isSucceeded = status === "succeeded"
                const isFailed = status === "failed"
                const currentLabel = formatRuntimeVersion(runtime.version)
                const latestLabel = formatRuntimeVersion(latestVersion)
                const updatedLabel = formatRuntimeVersion(state?.newVersion ?? latestVersion)
                const label = runtimeLabel(runtime.id)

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
                          {label}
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
                            <span>{currentLabel}</span>
                            <span aria-hidden className="mx-1 text-warning">→</span>
                            <span className="font-medium text-foreground">{latestLabel}</span>
                          </p>
                        )}
                      </div>
                    </div>

                    <div className="shrink-0">
                      {isBusy ? (
                        <Button type="button" size="xs" variant="secondary" disabled className="gap-1">
                          <Loader2 className="size-3 animate-spin" aria-hidden />
                          {status === "queued" ? "Queued…" : "Updating…"}
                        </Button>
                      ) : isSucceeded ? (
                        <span
                          className="grid size-6 place-items-center text-(--approval-pass)"
                          aria-label={`${label} updated`}
                        >
                          <Check className="size-4" aria-hidden />
                        </span>
                      ) : (
                        <Button
                          type="button"
                          size="xs"
                          variant={isFailed ? "secondary" : "default"}
                          onClick={() =>
                            void onTriggerUpdate({
                              machineId: machine.id,
                              runtimeId: runtime.id,
                              previousVersion: runtime.version,
                            })
                          }
                        >
                          {isFailed ? "Try again" : "Update"}
                        </Button>
                      )}
                    </div>
                  </div>
                )
              })}
            </div>
          </div>
        ))}
      </div>
    </div>
  )
}
