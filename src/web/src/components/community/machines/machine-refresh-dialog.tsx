"use client"

import type { MachineSummary } from "@/hooks/community/use-machines"
import { machineName } from "@/lib/community/machine-name"
import { tid } from "@/lib/community/testids"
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
          <AlertDialogTitle>Restart &amp; reload {machine ? machineName(machine) : "machine"}?</AlertDialogTitle>
          <AlertDialogDescription>
            Restarts the connector on this machine so it picks up newly installed AI agents or sign-in changes. Active bots will pause briefly and reconnect automatically.
          </AlertDialogDescription>
        </AlertDialogHeader>
        <AlertDialogFooter>
          <AlertDialogCancel>Cancel</AlertDialogCancel>
          <AlertDialogAction variant="destructive" data-testid={tid.machineRefreshConfirm} onClick={() => machine && onConfirm(machine)}>
            Restart &amp; reload
          </AlertDialogAction>
        </AlertDialogFooter>
      </AlertDialogContent>
    </AlertDialog>
  )
}
