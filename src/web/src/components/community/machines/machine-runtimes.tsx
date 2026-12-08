"use client"

import { useState, type CSSProperties } from "react"
import type { CommunityMachineRuntime } from "@alook/shared"
import { Check, ChevronDown, CircleAlert, Copy } from "@/components/icons/lucide";
import { ProviderLogo } from "@/components/brand/provider-logo"
import { Tooltip, TooltipTrigger, TooltipContent } from "@/components/ui/tooltip"
import { Popover, PopoverContent, PopoverTitle, PopoverTrigger } from "@/components/ui/popover"
import { Button } from "@/components/ui/button"
import { Badge } from "@/components/ui/badge"
import { toast } from "sonner"
import { copyTextToClipboard } from "@/lib/clipboard"
import { cn } from "@/lib/utils"
import { runtimeLabel, visibleRuntimes } from "@/lib/community/bots/runtime-label"
import { buildRuntimeFixPrompt } from "@/lib/community/fix-prompt"

const chipBase =
  "h-auto max-w-40 gap-2 px-2 py-1 text-xs"

function UnhealthyRuntimesDisclosure({
  runtimes,
  machineName,
}: {
  runtimes: CommunityMachineRuntime[]
  machineName?: string
}) {
  const [expanded, setExpanded] = useState(false)
  return (
    <>
      {expanded && runtimes.map((r) => <RuntimeChip key={r.id} runtime={r} machineName={machineName} />)}
      <button
        type="button"
        data-slot="machine-runtimes-unavailable-toggle"
        aria-expanded={expanded}
        onClick={() => setExpanded((open) => !open)}
        className="inline-flex items-center gap-1 rounded-full px-2 py-1 text-xs font-medium text-muted-foreground/80 transition duration-150 hover:bg-muted/70 hover:text-foreground active:scale-95 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring motion-reduce:transition-none"
      >
        {expanded ? "Hide unavailable" : `+${runtimes.length} unavailable`}
      </button>
    </>
  )
}

export function MachineRuntimes({
  runtimes,
  machineName,
}: {
  runtimes: CommunityMachineRuntime[] | undefined
  machineName?: string
}) {
  // Nullish guard — a legacy CommunityMachineSummary cached client-side may
  // still be missing this field. Do not throw; render nothing.
  const list = visibleRuntimes(runtimes ?? [])
  if (list.length === 0) return null

  const healthy = list.filter((r) => r.status !== "unhealthy")
  const unhealthy = list.filter((r) => r.status === "unhealthy")
  const items =
    healthy.length === 0
      ? unhealthy.map((r) => <RuntimeChip key={r.id} runtime={r} machineName={machineName} />)
      : [
          ...healthy.map((r) => <RuntimeChip key={r.id} runtime={r} machineName={machineName} />),
          ...(unhealthy.length > 0
            ? [<UnhealthyRuntimesDisclosure key="__unavailable__" runtimes={unhealthy} machineName={machineName} />]
            : []),
        ]
  return (
    <div className="mt-1 flex flex-wrap items-center gap-2">
      {items}
    </div>
  )
}

function runtimeStickerTilt(name: string): CSSProperties {
  let hash = 2166136261
  for (const character of name) hash = Math.imul(hash ^ character.charCodeAt(0), 16777619) >>> 0
  const angle = (hash & 1 ? -1 : 1) * (0.5 + ((hash >>> 1) % 16) / 10)
  return { "--runtime-badge-tilt": `${angle.toFixed(1)}deg` } as CSSProperties
}

/** The machine-row runtime sticker without status; the landing runtime list shows the same badge (Gus #3214). */
export function RuntimeBadge({ id, label = runtimeLabel(id) }: { id: string; label?: string }) {
  return (
    <Badge style={runtimeStickerTilt(label)} variant="ghost" data-machine-runtime className={chipBase}>
      <ProviderLogo provider={id} className="size-3.5 shrink-0" />
      <span className="truncate font-medium">{label}</span>
    </Badge>
  )
}

function UnhealthyRuntimePopoverChip({
  runtime,
  machineName,
  stickerStyle,
  chipInner,
}: {
  runtime: CommunityMachineRuntime
  machineName?: string
  stickerStyle: CSSProperties
  chipInner: React.ReactNode
}) {
  const [copied, setCopied] = useState(false)
  const [detailsOpen, setDetailsOpen] = useState(false)
  const label = runtimeLabel(runtime.id)
  const fixPrompt = buildRuntimeFixPrompt({
    runtimeLabel: label,
    runtimeId: runtime.id,
    machineName,
    error: runtime.lastError,
  })

  const copyFixPrompt = async () => {
    try {
      await copyTextToClipboard(fixPrompt)
      setCopied(true)
      toast.success("Fix prompt copied")
    } catch {
      toast.error("Copy failed")
    }
  }

  return (
    <Popover onOpenChange={(open) => { if (!open) { setCopied(false); setDetailsOpen(false) } }}>
      <PopoverTrigger
        data-slot="badge"
        render={
          <Badge
            variant="ghost"
            style={stickerStyle}
            data-machine-runtime
            render={<button type="button" />}
            aria-label={`${label} unavailable — view fix instructions`}
            className={cn(
              chipBase,
              "cursor-pointer text-warning opacity-80 transition-opacity hover:opacity-100",
              "focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring focus-visible:ring-offset-2",
            )}
          >
            {chipInner}
          </Badge>
        }
      />
      <PopoverContent side="bottom" align="start" className="w-80 max-w-[calc(var(--app-safe-width)-2rem)] p-4">
        <div className="flex flex-col gap-3">
          <div className="flex flex-col gap-1">
            <PopoverTitle className="text-sm font-medium text-foreground">
              {label} isn&apos;t ready
            </PopoverTitle>
            <p className="text-xs leading-relaxed text-muted-foreground">
              Make sure {label} is installed and signed in on {machineName || "this machine"}, then restart the connector.
            </p>
          </div>
          {runtime.lastError ? (
            <div className="flex flex-col gap-1.5">
              <Button
                type="button"
                variant="ghost"
                size="sm"
                aria-expanded={detailsOpen}
                onClick={() => setDetailsOpen((open) => !open)}
                className="-ml-2 w-fit gap-1.5 px-2 text-xs text-muted-foreground hover:text-foreground"
              >
                <ChevronDown
                  aria-hidden
                  className={cn(
                    "size-3.5 shrink-0 transition-transform duration-150 motion-reduce:transition-none",
                    detailsOpen ? "rotate-0" : "-rotate-90",
                  )}
                />
                Technical details
              </Button>
              {detailsOpen ? (
                <code className="block rounded-md bg-muted/50 p-2 font-mono text-xs leading-relaxed wrap-anywhere text-destructive">
                  {runtime.lastError}
                </code>
              ) : null}
            </div>
          ) : null}
          <Button
            type="button"
            variant="outline"
            className="w-full gap-1.5"
            onClick={() => void copyFixPrompt()}
          >
            {copied ? <Check className="size-3.5" aria-hidden /> : <Copy className="size-3.5" aria-hidden />}
            {copied ? "Copied fix prompt" : "Copy fix prompt for your AI agent"}
          </Button>
        </div>
      </PopoverContent>
    </Popover>
  )
}

function RuntimeChip({ runtime, machineName }: { runtime: CommunityMachineRuntime; machineName?: string }) {
  const unhealthy = runtime.status === "unhealthy"
  const stickerStyle = runtimeStickerTilt(runtimeLabel(runtime.id))

  const chipInner = (
    <>
      {unhealthy ? (
        <CircleAlert className="size-3 shrink-0" aria-hidden />
      ) : (
        <ProviderLogo provider={runtime.id} className="size-3.5 shrink-0" />
      )}
      <span className="truncate font-medium">{runtimeLabel(runtime.id)}</span>
    </>
  )

  if (unhealthy) {
    return (
      <UnhealthyRuntimePopoverChip
        runtime={runtime}
        machineName={machineName}
        stickerStyle={stickerStyle}
        chipInner={chipInner}
      />
    )
  }

  const tooltipText = runtime.version
  if (!tooltipText) {
    return (
      <Badge style={stickerStyle} variant="ghost" data-machine-runtime className={chipBase}>{chipInner}</Badge>
    )
  }
  return (
    <Tooltip>
      <TooltipTrigger
        data-slot="badge"
        render={
          <Badge
            variant="ghost"
            style={stickerStyle}
            data-machine-runtime
            render={<button type="button" />}
            aria-label={`${runtimeLabel(runtime.id)} ${runtime.version}`}
            className={cn(
              chipBase,
              "transition-colors",
              "focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring focus-visible:ring-offset-2"
            )}
          >
            {chipInner}
          </Badge>
        }
      />
      <TooltipContent side="top" sideOffset={4}>
        {tooltipText}
      </TooltipContent>
    </Tooltip>
  )
}
