"use client"

import * as msg from "#paraglide/messages"
import { common_action_cancel } from "#paraglide/messages/common_action_cancel"
import { community_machines_action_restart } from "#paraglide/messages/community_machines_action_restart"
import { community_machines_refresh_dialog_desc } from "#paraglide/messages/community_machines_refresh_dialog_desc"
import { community_machines_refresh_dialog_title } from "#paraglide/messages/community_machines_refresh_dialog_title"
import { community_machines_this_computer } from "#paraglide/messages/community_machines_this_computer"
import { community_machines_update_dialog_desc } from "#paraglide/messages/community_machines_update_dialog_desc"
import type { MachineSummary } from "@/hooks/community/use-machines"
import { machineName } from "@/lib/community/bots/machine-name"
import { tid } from "@/lib/community/testids"
import { ConfirmDialog } from "@/components/ui/confirm-dialog"
import {
  AlertDialog,
  AlertDialogContent,
  AlertDialogHeader,
  AlertDialogTitle,
  AlertDialogDescription,
  AlertDialogFooter,
  AlertDialogAction,
  AlertDialogCancel,
} from "@/components/ui/alert-dialog"

export function MachineRefreshDialog({ machine, onOpenChange, onConfirm }: {
  machine: MachineSummary | null
  onOpenChange: (open: boolean) => void
  onConfirm: (machine: MachineSummary) => void
}) {
  return (
    <AlertDialog open={Boolean(machine)} onOpenChange={onOpenChange}>
      <AlertDialogContent>
        <AlertDialogHeader>
          <AlertDialogTitle>
            {community_machines_refresh_dialog_title({
              machine: machine ? machineName(machine) : community_machines_this_computer(),
            })}
          </AlertDialogTitle>
          <AlertDialogDescription>
            {community_machines_refresh_dialog_desc()}
          </AlertDialogDescription>
        </AlertDialogHeader>
        <AlertDialogFooter>
          <AlertDialogCancel>{common_action_cancel()}</AlertDialogCancel>
          <AlertDialogAction
            variant="destructive"
            data-testid={tid.machineRefreshConfirm}
            onClick={() => machine && onConfirm(machine)}
          >
            {community_machines_action_restart()}
          </AlertDialogAction>
        </AlertDialogFooter>
      </AlertDialogContent>
    </AlertDialog>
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
      alert
      open={!!machine}
      onOpenChange={onOpenChange}
      title={msg.community_machines_list_update_confirm_title({
        machineName: machine ? machineName(machine) : community_machines_this_computer(),
      })}
      description={community_machines_update_dialog_desc()}
      confirmLabel={msg.community_machines_list_install_update()}
      confirmTestId={tid.machineUpdateConfirm}
      onConfirm={() => { if (machine) onConfirm(machine) }}
    />
  )
}
