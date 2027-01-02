"use client"

import { community_machines_action_restart } from "#paraglide/messages/community_machines_action_restart"
import { community_machines_list_install_update } from "#paraglide/messages/community_machines_list_install_update"
import {
  community_machines_list_update_confirm_title,
} from "#paraglide/messages/community_machines_list_update_confirm_title"
import { community_machines_refresh_dialog_desc } from "#paraglide/messages/community_machines_refresh_dialog_desc"
import { community_machines_refresh_dialog_title } from "#paraglide/messages/community_machines_refresh_dialog_title"
import { community_machines_this_computer } from "#paraglide/messages/community_machines_this_computer"
import { community_machines_update_dialog_desc } from "#paraglide/messages/community_machines_update_dialog_desc"
import type { MachineSummary } from "@/hooks/community/use-machines"
import { machineName } from "@/lib/community/bots/machine-name"
import { tid } from "@/lib/community/testids"
import { ConfirmDialog } from "@/components/ui/confirm-dialog"

export function MachineRefreshDialog({ machine, onOpenChange, onConfirm }: {
  machine: MachineSummary | null
  onOpenChange: (open: boolean) => void
  onConfirm: (machine: MachineSummary) => void
}) {
  return (
    <ConfirmDialog
      open={Boolean(machine)}
      onOpenChange={onOpenChange}
      title={community_machines_refresh_dialog_title({
        machine: machine ? machineName(machine) : community_machines_this_computer(),
      })}
      description={community_machines_refresh_dialog_desc()}
      confirmLabel={community_machines_action_restart()}
      confirmVariant="destructive"
      confirmTestId={tid.machineRefreshConfirm}
      onConfirm={() => {
        if (machine) onConfirm(machine)
      }}
    />
  )
}

export function MachineUpdateDialog({
  machine,
  onOpenChange,
  onConfirm,
}: {
  machine: MachineSummary | null
  onOpenChange: (open: boolean) => void
  onConfirm: (machine: MachineSummary) => void
}) {
  return (
    <ConfirmDialog
      open={!!machine}
      onOpenChange={onOpenChange}
      title={community_machines_list_update_confirm_title({
        machineName: machine ? machineName(machine) : community_machines_this_computer(),
      })}
      description={community_machines_update_dialog_desc()}
      confirmLabel={community_machines_list_install_update()}
      confirmTestId={tid.machineUpdateConfirm}
      onConfirm={() => { if (machine) onConfirm(machine) }}
    />
  )
}
