"use client"

import { useRef, type ReactNode } from "react"
import type { PiiPlugin } from "@alook/shared"
import { useAtom, useCreateAtom } from "@tanstack/react-store"
import { MoreHorizontal, Trash2 } from "@/components/icons/lucide"
import { Button } from "@/components/ui/button"
import { Switch } from "@/components/ui/switch"
import { DropdownMenu, DropdownMenuContent, DropdownMenuItem, DropdownMenuTrigger } from "@/components/ui/dropdown-menu"
import { Tooltip, TooltipContent, TooltipTrigger } from "@/components/ui/tooltip"
import { useScrollHighlightedRowIntoView } from "@/hooks/community/use-scroll-highlighted-row"
import { useHoverCapable } from "@/hooks/use-hover-capable"
import { ConfirmDialog } from "@/components/ui/confirm-dialog"
import { cn } from "@/lib/utils"
import styles from "./bot-pii-playground.module.css"
import { BotPiiStarterPresets } from "./bot-pii-starter-presets"


export function BotPiiList({
  botName,
  plugins,
  pending,
  unavailable,
  machineOffline = false,
  reconnectAction,
  onStartPreset,
  startingPreset = false,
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
  machineOffline?: boolean
  reconnectAction?: ReactNode
  onStartPreset?: (prompt: string) => void
  startingPreset?: boolean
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
      {unavailable ? (
        <div role="status" className="flex flex-wrap items-center justify-between gap-2 rounded-lg border border-border/50 bg-muted/40 px-3 py-2 text-sm text-muted-foreground">
          <span>{unavailable}</span>
          {reconnectAction}
        </div>
      ) : null}
      {error ? <p role="alert" className="text-sm text-destructive">{error}</p> : null}
      {plugins.length === 0 ? (
        machineOffline ? null : (
          <BotPiiStarterPresets
            botName={botName}
            disabled={disabled || startingPreset}
            onSelectPreset={onStartPreset}
          />
        )
      ) : (
        <>
          <ol
            className={cn(styles.surface, styles.list, "overflow-hidden rounded-xl")}
            aria-label="Filter execution order"
          >
            {plugins.map((plugin, index) => {
              const isHighlighted = activeHighlightId === plugin.id
              return (
                <li
                  key={plugin.id}
                  ref={(el) => { rowRefs.current[plugin.id] = el }}
                  data-highlighted={isHighlighted ? "true" : undefined}
                  onPointerDown={isHighlighted ? () => onDismissHighlight?.() : undefined}
                  className={cn(
                    "flex min-w-0 items-start justify-between gap-3 px-4 py-3.5 transition-colors",
                    !plugin.enabled && "bg-muted/35 dark:bg-white/2",
                    isHighlighted && "relative z-10 bg-primary/5 ring-2 ring-inset ring-primary/50",
                  )}
                  data-testid={`pii-plugin-${plugin.id}`}
                >
                  <div className="flex min-w-0 flex-1 items-start gap-3">
                    <span
                      aria-hidden="true"
                      className={cn(
                        "mt-0.5 flex size-6 shrink-0 items-center justify-center rounded-md border font-mono text-xs font-medium tabular-nums",
                        plugin.enabled
                          ? "border-foreground/12 bg-muted/80 text-foreground/80 dark:border-white/10 dark:bg-white/6"
                          : "border-foreground/8 bg-muted/45 text-muted-foreground/70 dark:border-white/6 dark:bg-white/3",
                      )}
                    >
                      {index + 1}
                    </span>
                    <div className="flex min-w-0 flex-1 flex-col gap-1">
                      <div className="flex flex-wrap items-center gap-x-2 gap-y-0.5">
                        <h4
                          className={cn(
                            "wrap-break-word text-sm font-semibold leading-snug",
                            plugin.enabled ? "text-foreground" : "text-muted-foreground",
                          )}
                        >
                          {plugin.name}
                        </h4>
                        <span className="inline-flex items-center gap-1.5 text-xs text-muted-foreground">
                          <span
                            aria-hidden="true"
                            className={cn(
                              "size-1.5 shrink-0 rounded-full",
                              plugin.enabled ? "bg-approval-pass" : "bg-muted-foreground/40",
                            )}
                          />
                          {plugin.enabled ? "Active" : "Off"}
                        </span>
                      </div>
                      <p
                        id={`pii-description-${plugin.id}`}
                        className="max-w-prose wrap-break-word text-sm leading-relaxed text-muted-foreground"
                      >
                        {plugin.description}
                      </p>
                    </div>
                  </div>
                  <div className="-my-1.5 -mr-1.5 flex shrink-0 items-center gap-0.5">
                    <div className="flex size-11 items-center justify-center">
                      <Switch className="after:-inset-x-1.5 after:-inset-y-3.5" checked={plugin.enabled} disabled={disabled} onCheckedChange={(enabled) => { if (activeHighlightId) onDismissHighlight?.(); onSetEnabled(plugin.id, enabled) }} aria-label={`${plugin.name} filter`} aria-describedby={`pii-description-${plugin.id}`} data-testid={`pii-plugin-${plugin.id}-switch`} />
                    </div>
                    <DropdownMenu onOpenChange={(open) => { if (open && activeHighlightId) onDismissHighlight?.() }}>
                      {(() => {
                        const triggerButton = (
                          <Button variant="ghost" size="icon" className="size-11 sm:size-9" disabled={disabled} aria-label={`Actions for ${plugin.name}`} data-testid={`pii-plugin-${plugin.id}-menu`} />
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
