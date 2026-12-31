"use client"

import type { MachineSummary } from "@/hooks/community/use-machines"
import { common_status_online } from "#paraglide/messages/common_status_online"
import { community_bots_machine_all_offline_hint } from "#paraglide/messages/community_bots_machine_all_offline_hint"
import { community_bots_machine_empty_hint } from "#paraglide/messages/community_bots_machine_empty_hint"
import { community_bots_machine_label } from "#paraglide/messages/community_bots_machine_label"
import {
  community_shell_daemon_update_status_offline,
} from "#paraglide/messages/community_shell_daemon_update_status_offline"
import {
  community_shell_rail_offline_machines_open,
} from "#paraglide/messages/community_shell_rail_offline_machines_open"
import { home_demo_connect_machine_short } from "#paraglide/messages/home_demo_connect_machine_short"
import { isPresenceOnline } from "@alook/shared"
import { Button } from "@/components/ui/button"
import { Label } from "@/components/ui/label"
import { FieldLabel } from "@/components/ui/field"
import { RadioGroup, RadioGroupItem } from "@/components/ui/radio-group"
import { machineName } from "@/lib/community/bots/machine-name"
import { cn } from "@/lib/utils"

export function BotMachineField({ machines, machineId, onChange, onOpenMachines, error, radioName = "bot-machine" }: {
  machines: MachineSummary[]
  machineId: string
  onChange: (id: string) => void
  onOpenMachines?: () => void
  error?: string
  radioName?: string
}) {
  return (
          <div className="flex flex-col gap-2">
            <Label className="text-xs text-muted-foreground">{community_bots_machine_label()}</Label>
            {machines.length === 0 ? (
              <div
                data-slot="bot-machine-empty"
                className="flex flex-col items-start gap-2.5 rounded-lg bg-muted/35 p-3"
              >
                <p className="text-xs leading-relaxed text-muted-foreground">
                  {community_bots_machine_empty_hint()}
                </p>
                {onOpenMachines ? (
                  <Button
                    type="button"
                    variant="outline"
                    size="sm"
                    className="min-h-11 sm:min-h-8"
                    onClick={onOpenMachines}
                  >
                    {home_demo_connect_machine_short()}
                  </Button>
                ) : null}
              </div>
            ) : (
              <RadioGroup
                value={machineId}
                name={radioName}
                onValueChange={(value) => onChange(value as string)}
                className="flex flex-col gap-2"
                aria-label={community_bots_machine_label()}
                data-testid="bot-machine-picker"
              >
                {machines.map((m) => {
                  const online = isPresenceOnline(m.status)
                  const selected = machineId === m.id
                  return (
                    <FieldLabel
                      key={m.id}
                      variant="option"
                      data-selected={selected || undefined}
                      className={cn(
                        "items-center p-2",
                        !online && "opacity-40 pointer-events-none",
                      )}
                    >
                      <RadioGroupItem
                        value={m.id}
                        disabled={!online}
                        className="size-3.5"
                      />
                      <span className="text-sm">{machineName(m)}</span>
                      <span
                        className={cn(
                          "ml-auto inline-flex items-center gap-1 text-xs",
                          online ? "text-approval-pass dark:text-status-online" : "text-muted-foreground",
                        )}
                      >
                        <span
                          className={cn(
                            "inline-block size-1.5 rounded-full",
                            online ? "bg-status-online" : "bg-status-offline",
                          )}
                        />
                        {online ? common_status_online() : community_shell_daemon_update_status_offline()}
                      </span>
                    </FieldLabel>
                  )
                })}
              </RadioGroup>
            )}
            {machines.length > 0 && !machines.some((m) => isPresenceOnline(m.status)) && (
              <div
                data-slot="bot-machines-offline"
                className="flex flex-wrap items-center justify-between gap-2 rounded-lg bg-muted/35 p-3"
              >
                <p className="min-w-0 flex-1 text-xs leading-relaxed text-muted-foreground">
                  {community_bots_machine_all_offline_hint()}
                </p>
                {onOpenMachines ? (
                  <Button
                    type="button"
                    variant="outline"
                    size="sm"
                    className="min-h-11 shrink-0 sm:min-h-8"
                    onClick={onOpenMachines}
                  >
                    {community_shell_rail_offline_machines_open()}
                  </Button>
                ) : null}
              </div>
            )}
            {error && (
              <p className="text-xs text-destructive">{error}</p>
            )}
          </div>
  )
}
