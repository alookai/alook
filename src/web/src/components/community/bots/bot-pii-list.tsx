"use client"

import { EmptyState } from "../empty-state"
import type { PiiPlugin } from "@alook/shared"
import { useAtom, useCreateAtom } from "@tanstack/react-store"
import { MoreHorizontal, Trash2, Shield } from "@/components/icons/lucide";
import { Button } from "@/components/ui/button"
import { Switch } from "@/components/ui/switch"
import { DropdownMenu, DropdownMenuContent, DropdownMenuItem, DropdownMenuTrigger } from "@/components/ui/dropdown-menu"
import { Tooltip, TooltipContent, TooltipTrigger } from "@/components/ui/tooltip"
import { useHoverCapable } from "@/hooks/use-hover-capable"
import { AlertDialog, AlertDialogAction, AlertDialogCancel, AlertDialogContent, AlertDialogDescription, AlertDialogFooter, AlertDialogHeader, AlertDialogTitle } from "@/components/ui/alert-dialog"


export function BotPiiList({
  botName,
  plugins,
  pending,
  unavailable,
  error,
  onSetEnabled,
  onDelete,
}: {
  botName: string
  plugins: readonly PiiPlugin[]
  pending: boolean
  unavailable?: string
  error?: string
  onSetEnabled: (id: string, enabled: boolean) => void
  onDelete: (id: string) => Promise<boolean>
}) {
  const [deletingId, setDeletingId] = useAtom(useCreateAtom<string | null>(null))
  const hoverCapable = useHoverCapable()
  const deleting = plugins.find((plugin) => plugin.id === deletingId)
  const disabled = pending || Boolean(unavailable)

  return (
    <div className="flex flex-col gap-4" data-testid="pii-pipeline" aria-busy={pending}>
      {unavailable ? <p role="status" className="text-sm text-muted-foreground">{unavailable}</p> : null}
      {error ? <p role="alert" className="text-sm text-destructive">{error}</p> : null}
      {plugins.length === 0 ? (
        <EmptyState icon={Shield} label="No filters yet" description={`Ask ${botName} to automatically hide sensitive info (like phone numbers, emails, or passwords) before sending messages.`} />
      ) : (
        <>
          <ol className="divide-y divide-border rounded-xl border border-border" aria-label="Filter execution order">
            {plugins.map((plugin, index) => (
              <li key={plugin.id} className="flex min-w-0 gap-4 p-4" data-testid={`pii-plugin-${plugin.id}`}>
                <span aria-hidden="true" className="flex size-8 shrink-0 items-center justify-center rounded-full bg-muted text-sm tabular-nums text-muted-foreground">{index + 1}</span>
                <div className="flex min-w-0 flex-1 flex-col gap-2">
                <div className="flex min-w-0 items-center gap-2">
                <div className="min-w-0 flex-1">
                  <h4 className="wrap-break-word text-sm font-medium">{plugin.name}</h4>
                  <p className="text-xs text-muted-foreground">{plugin.enabled ? "Enabled" : "Disabled"}</p>
                </div>
                <div className="flex shrink-0 items-center gap-1">
                  <div className="flex size-11 items-center justify-center">
                    <Switch className="after:-inset-x-1.5 after:-inset-y-3.5" checked={plugin.enabled} disabled={disabled} onCheckedChange={(enabled) => onSetEnabled(plugin.id, enabled)} aria-label={`${plugin.name} filter`} aria-describedby={`pii-description-${plugin.id}`} data-testid={`pii-plugin-${plugin.id}-switch`} />
                  </div>
                  <DropdownMenu>
                    {(() => {
                      const triggerButton = (
                        <Button variant="ghost" size="icon" className="size-11" disabled={disabled} aria-label={`Actions for ${plugin.name}`} data-testid={`pii-plugin-${plugin.id}-menu`} />
                      )
                      if (!hoverCapable) {
                        return (
                          <DropdownMenuTrigger render={triggerButton}>
                            <MoreHorizontal className="size-4" />
                          </DropdownMenuTrigger>
                        )
                      }
                      return (
                        <Tooltip>
                          <DropdownMenuTrigger render={<TooltipTrigger render={triggerButton} />}>
                            <MoreHorizontal className="size-4" />
                          </DropdownMenuTrigger>
                          <TooltipContent>Filter actions</TooltipContent>
                        </Tooltip>
                      )
                    })()}
                    <DropdownMenuContent align="end">
                      <DropdownMenuItem variant="destructive" className="whitespace-nowrap" onClick={() => setDeletingId(plugin.id)}><Trash2 className="size-4" />Delete</DropdownMenuItem>
                    </DropdownMenuContent>
                  </DropdownMenu>
                </div>
                </div>
                <p id={`pii-description-${plugin.id}`} className="max-w-prose wrap-break-word text-sm leading-relaxed text-muted-foreground">{plugin.description}</p>
                </div>
              </li>
            ))}
          </ol>
        </>
      )}
      <AlertDialog open={Boolean(deleting)} onOpenChange={(open) => { if (!open && !pending) setDeletingId(null) }}>
        <AlertDialogContent>
          <AlertDialogHeader>
            <AlertDialogTitle>Delete {deleting?.name}?</AlertDialogTitle>
            <AlertDialogDescription>This removes the filter from {botName}’s filters on this machine. Disable it instead if you may need it again.</AlertDialogDescription>
          </AlertDialogHeader>
          {error ? <p role="alert" className="text-sm text-destructive">{error}</p> : null}
          {unavailable ? <p role="status" className="text-sm text-muted-foreground">{unavailable}</p> : null}
          <AlertDialogFooter>
            <AlertDialogCancel disabled={pending}>Cancel</AlertDialogCancel>
            <AlertDialogAction disabled={disabled} variant="destructive" onClick={async () => { if (deleting && await onDelete(deleting.id)) setDeletingId(null) }}>
              {pending ? "Deleting…" : "Delete filter"}
            </AlertDialogAction>
          </AlertDialogFooter>
        </AlertDialogContent>
      </AlertDialog>
    </div>
  )
}
