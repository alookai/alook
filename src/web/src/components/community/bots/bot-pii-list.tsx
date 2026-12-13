"use client"

import { useRef } from "react"
import { EmptyState } from "../empty-state"
import type { PiiPlugin } from "@alook/shared"
import { useAtom, useCreateAtom } from "@tanstack/react-store"
import { MoreHorizontal, Trash2, Shield } from "@/components/icons/lucide";
import { Button } from "@/components/ui/button"
import { Switch } from "@/components/ui/switch"
import { DropdownMenu, DropdownMenuContent, DropdownMenuItem, DropdownMenuTrigger } from "@/components/ui/dropdown-menu"
import { Tooltip, TooltipContent, TooltipTrigger } from "@/components/ui/tooltip"
import { useScrollHighlightedRowIntoView } from "@/hooks/community/use-scroll-highlighted-row"
import { useHoverCapable } from "@/hooks/use-hover-capable"
import { ConfirmDialog } from "@/components/ui/confirm-dialog"
import { cn } from "@/lib/utils"


export function BotPiiList({
  botName,
  plugins,
  pending,
  unavailable,
  error,
  highlightedFilterId,
  onDismissHighlight,
  onSetEnabled,
  onDelete,
}: {
  botName: string
  plugins: readonly PiiPlugin[]
  pending: boolean
  unavailable?: string
  error?: string
  highlightedFilterId?: string
  onDismissHighlight?: () => void
  onSetEnabled: (id: string, enabled: boolean) => void
  onDelete: (id: string) => Promise<boolean>
}) {
  const [deletingId, setDeletingId] = useAtom(useCreateAtom<string | null>(null))
  const hoverCapable = useHoverCapable()
  const rowRefs = useRef<Record<string, HTMLLIElement | null>>({})
  const deleting = plugins.find((plugin) => plugin.id === deletingId)
  const disabled = pending || Boolean(unavailable)
  const activeHighlightId = highlightedFilterId && plugins.some((plugin) => plugin.id === highlightedFilterId)
    ? highlightedFilterId
    : undefined

  useScrollHighlightedRowIntoView(activeHighlightId, rowRefs)

  return (
    <div className="flex flex-col gap-4" data-testid="pii-pipeline" aria-busy={pending}>
      {unavailable ? <p role="status" className="text-sm text-muted-foreground">{unavailable}</p> : null}
      {error ? <p role="alert" className="text-sm text-destructive">{error}</p> : null}
      {plugins.length === 0 ? (
        <EmptyState icon={Shield} label="No filters yet" description={`Ask ${botName} to automatically hide sensitive info (like phone numbers, emails, or passwords) before sending messages.`} />
      ) : (
        <>
          <ol className="divide-y divide-border rounded-xl border border-border" aria-label="Filter execution order">
            {plugins.map((plugin, index) => {
              const isHighlighted = activeHighlightId === plugin.id
              return (
              <li
                key={plugin.id}
                ref={(el) => { rowRefs.current[plugin.id] = el }}
                data-highlighted={isHighlighted ? "true" : undefined}
                onPointerDown={isHighlighted ? () => onDismissHighlight?.() : undefined}
                className={cn(
                  "flex min-w-0 gap-4 p-4 transition-colors",
                  isHighlighted && "relative z-10 rounded-lg bg-primary/5 ring-2 ring-inset ring-primary/50",
                )}
                data-testid={`pii-plugin-${plugin.id}`}
              >
                <span aria-hidden="true" className="flex size-8 shrink-0 items-center justify-center rounded-full bg-muted text-sm tabular-nums text-muted-foreground">{index + 1}</span>
                <div className="flex min-w-0 flex-1 flex-col gap-2">
                <div className="flex min-w-0 items-center gap-2">
                <div className="min-w-0 flex-1">
                  <h4 className="wrap-break-word text-sm font-medium">{plugin.name}</h4>
                  <p className="text-xs text-muted-foreground">{plugin.enabled ? "Enabled" : "Disabled"}</p>
                </div>
                <div className="flex shrink-0 items-center gap-1">
                  <div className="flex size-11 items-center justify-center">
                    <Switch className="after:-inset-x-1.5 after:-inset-y-3.5" checked={plugin.enabled} disabled={disabled} onCheckedChange={(enabled) => { if (activeHighlightId) onDismissHighlight?.(); onSetEnabled(plugin.id, enabled) }} aria-label={`${plugin.name} filter`} aria-describedby={`pii-description-${plugin.id}`} data-testid={`pii-plugin-${plugin.id}-switch`} />
                  </div>
                  <DropdownMenu onOpenChange={(open) => { if (open && activeHighlightId) onDismissHighlight?.() }}>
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
              )
            })}
          </ol>
        </>
      )}
      <ConfirmDialog
        alert
        open={Boolean(deleting)}
        onOpenChange={(open) => { if (!open && !pending) setDeletingId(null) }}
        title={`Delete ${deleting?.name}?`}
        description={`This removes the filter from ${botName}’s filters on this machine. Disable it instead if you may need it again.`}
        error={error}
        status={unavailable}
        confirmLabel="Delete filter"
        loadingLabel="Deleting…"
        loading={pending}
        confirmDisabled={disabled}
        onConfirm={() => { void (async () => { if (deleting && await onDelete(deleting.id)) setDeletingId(null) })() }}
      />
    </div>
  )
}
