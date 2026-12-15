"use client"

import { useState, type CSSProperties } from "react"
import { hasNewerSemver, type CommunityMachineRuntime } from "@alook/shared"
import { ArrowUp, Check, ChevronDown, CircleAlert, Copy, Loader2 } from "@/components/icons/lucide"
import { ProviderLogo } from "@/components/brand/provider-logo"
import { Popover, PopoverContent, PopoverTitle, PopoverTrigger } from "@/components/ui/popover"
import { Button } from "@/components/ui/button"
import { IconButton } from "@/components/ui/icon-button"
import { Badge } from "@/components/ui/badge"
import { toast } from "sonner"
import { copyTextToClipboard } from "@/lib/clipboard"
import { cn } from "@/lib/utils"
import { runtimeLabel, visibleRuntimes } from "@/lib/community/bots/runtime-label"
import { buildRuntimeFixPrompt } from "@/lib/community/fix-prompt"
import {
  canShowManualRuntimeUpdate,
  canTriggerOneClickRuntimeUpdate,
  formatInstallMethodLabel,
  formatRuntimeVersion,
  getManualRuntimeUpdateCommand,
  getRuntimeUpdateEntry,
  isEntryStaleInFlight,
  isEntryStaleSucceeded,
  type RuntimeUpdateEntry,
  type RuntimeUpdateStateMap,
  type RuntimeUpdateTarget,
} from "@/lib/community/bots/runtime-updates"
import { tid } from "@/lib/community/testids"

const chipBase = "h-auto max-w-44 gap-2 px-2 py-1 text-xs"

export function HealthyRuntimePopoverChip({
  runtime,
  machineId,
  machineName,
  machineOnline = false,
  machineCapabilities,
  latestVersion,
  updateState,
  stickerStyle,
  onTriggerUpdate,
}: {
  runtime: CommunityMachineRuntime
  machineId?: string
  machineName?: string
  machineOnline?: boolean
  machineCapabilities?: readonly string[]
  latestVersion?: string | null
  updateState?: RuntimeUpdateEntry
  stickerStyle: CSSProperties
  onTriggerUpdate?: (input: RuntimeUpdateTarget) => void | Promise<void>
}) {
  const [copiedCmd, setCopiedCmd] = useState(false)
  const label = runtimeLabel(runtime.id)
  const currentLabel = formatRuntimeVersion(runtime.version)
  const latestLabel = formatRuntimeVersion(latestVersion)
  const isAppManaged = runtime.updateCapability === "app_managed"
  const supportsAuto = canTriggerOneClickRuntimeUpdate(runtime, {
    machineOnline,
    capabilities: machineCapabilities,
  })
  const activeState = isEntryStaleInFlight(updateState) || isEntryStaleSucceeded(updateState, latestVersion)
    ? undefined
    : updateState
  const hasUpdate = supportsAuto && hasNewerSemver(runtime.version, latestVersion)
  const manualCommand = canShowManualRuntimeUpdate(runtime, { machineOnline })
    ? getManualRuntimeUpdateCommand(runtime.id, runtime.installMethod)
    : null
  const hasManualUpdate = Boolean(manualCommand) && hasNewerSemver(runtime.version, latestVersion)
  const status = supportsAuto ? (activeState?.status ?? "idle") : "idle"
  const isBusy = status === "queued" || status === "updating"
  const isSucceeded = status === "succeeded"
  const isFailed = status === "failed"
  const showDot = hasUpdate && !isBusy && !isSucceeded && !isFailed
  const canClick = supportsAuto && Boolean(machineId) && Boolean(onTriggerUpdate)
  const methodCaption = !isAppManaged ? formatInstallMethodLabel(runtime.installMethod) : null
  const updatedLabel = formatRuntimeVersion(activeState?.newVersion ?? runtime.version ?? latestVersion)

  const copyManualCommand = async () => {
    if (!manualCommand) return
    try {
      await copyTextToClipboard(manualCommand)
      setCopiedCmd(true)
      toast.success("Update command copied")
    } catch {
      toast.error("Copy failed")
    }
  }

  const ariaLabel = isBusy
    ? `${label} — ${status === "queued" ? "update queued" : "updating"}`
    : isFailed
      ? `${label} — update failed`
      : showDot && latestLabel
        ? `${label}${currentLabel ? ` ${currentLabel}` : ""} — update available to ${latestLabel}`
        : currentLabel
          ? `${label} ${currentLabel}`
          : label

  const handleTrigger = () => {
    if (machineId && onTriggerUpdate && !isBusy) {
      void onTriggerUpdate({ machineId, runtimeId: runtime.id })
    }
  }
  const btnTestId = machineId ? tid.machineRuntimeUpdateButton(machineId, runtime.id) : undefined

  return (
    <Popover onOpenChange={(open) => { if (!open) setCopiedCmd(false) }}>
      <PopoverTrigger
        data-slot="badge"
        render={
          <Badge
            variant="ghost"
            style={stickerStyle}
            data-machine-runtime
            data-testid={machineId ? tid.machineRuntimeChip(machineId, runtime.id) : undefined}
            render={<button type="button" />}
            aria-label={ariaLabel}
            className={cn(
              chipBase,
              "cursor-pointer transition-colors",
              "focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring focus-visible:ring-offset-2",
            )}
          >
            <ProviderLogo provider={runtime.id} className="size-3.5 shrink-0" />
            <span className="truncate font-medium">{label}</span>
            {isBusy ? (
              <Loader2 className="size-3 shrink-0 animate-spin text-muted-foreground" aria-hidden />
            ) : isFailed ? (
              <CircleAlert className="size-3 shrink-0 text-destructive" aria-hidden />
            ) : showDot ? (
              <span
                aria-hidden
                data-slot="runtime-update-dot"
                className="size-1.5 shrink-0 rounded-full bg-warning"
              />
            ) : null}
          </Badge>
        }
      />
      <PopoverContent
        side="bottom"
        align="start"
        data-testid={machineId ? tid.machineRuntimePopover(machineId, runtime.id) : undefined}
        className="w-76 max-w-[calc(var(--app-safe-width)-2rem)] p-4"
      >
        <div className="flex flex-col gap-3">
          <div className="flex flex-col gap-1">
            <div className="flex items-center gap-2">
              <ProviderLogo provider={runtime.id} className="size-4 shrink-0" />
              <PopoverTitle className="truncate text-sm font-semibold text-foreground">
                {label}
              </PopoverTitle>
            </div>
            {isSucceeded ? (
              <p className="inline-flex items-center gap-1.5 text-xs font-medium text-(--approval-pass)">
                <Check className="size-3.5 shrink-0" aria-hidden />
                <span>{updatedLabel ? `Updated to ${updatedLabel}` : "Updated"}</span>
              </p>
            ) : (hasUpdate || hasManualUpdate) && currentLabel && latestLabel ? (
              <p className="font-mono text-xs text-muted-foreground">
                <span>{currentLabel}</span>
                <span aria-hidden className="mx-1.5 text-warning">→</span>
                <span className="font-medium text-foreground">{latestLabel}</span>
              </p>
            ) : currentLabel ? (
              <p className="text-xs text-muted-foreground">
                <span className="font-mono">{currentLabel}</span>
                {supportsAuto && Boolean(latestLabel) ? <span> · Up to date</span> : null}
              </p>
            ) : (
              <p className="text-xs text-muted-foreground">
                Installed on {machineName || "this computer"}
              </p>
            )}
            {methodCaption ? (
              <p className="text-xs text-muted-foreground">{methodCaption}</p>
            ) : null}
          </div>

          {isBusy ? (
            <Button type="button" size="sm" disabled className="w-full gap-1.5" data-testid={btnTestId}>
              <Loader2 className="size-3.5 animate-spin" aria-hidden />
              {status === "queued" ? "Queued…" : "Updating…"}
            </Button>
          ) : isFailed ? (
            <div className="flex flex-col gap-2">
              <p className="rounded-md border border-destructive/20 bg-destructive/5 px-2.5 py-2 text-xs leading-relaxed wrap-anywhere text-destructive">
                {activeState?.errorMessage || "Couldn’t complete the update."}
              </p>
              {canClick ? (
                <Button
                  type="button"
                  variant="secondary"
                  size="sm"
                  className="w-full"
                  data-testid={btnTestId}
                  onClick={handleTrigger}
                >
                  Try again
                </Button>
              ) : null}
            </div>
          ) : isAppManaged ? (
            <p className="text-xs text-muted-foreground">Managed by its desktop app</p>
          ) : hasUpdate && !isSucceeded && canClick ? (
            <Button type="button" size="sm" className="w-full gap-1.5" data-testid={btnTestId} onClick={handleTrigger}>
              <ArrowUp className="size-3.5" aria-hidden />
              Update
            </Button>
          ) : hasManualUpdate && manualCommand ? (
            <div className="flex items-center gap-1.5 rounded-md border border-border bg-muted/50 px-2.5 py-1.5">
              <code className="min-w-0 flex-1 truncate font-mono text-xs text-foreground">{manualCommand}</code>
              <IconButton
                type="button"
                variant="ghost"
                size="icon-xs"
                tooltip={copiedCmd ? "Copied" : "Copy update command"}
                aria-label="Copy update command"
                onClick={() => void copyManualCommand()}
              >
                {copiedCmd ? <Check className="size-3.5" aria-hidden /> : <Copy className="size-3.5" aria-hidden />}
              </IconButton>
            </div>
          ) : null}
        </div>
      </PopoverContent>
    </Popover>
  )
}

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
  machineId,
  machineName,
  machineOnline,
  machineCapabilities,
  latestVersions,
  updateStates,
  onTriggerRuntimeUpdate,
}: {
  runtimes: CommunityMachineRuntime[] | undefined
  machineId?: string
  machineName?: string
  machineOnline?: boolean
  machineCapabilities?: readonly string[]
  latestVersions?: Readonly<Record<string, string | null>>
  updateStates?: RuntimeUpdateStateMap
  onTriggerRuntimeUpdate?: (input: RuntimeUpdateTarget) => void | Promise<void>
}) {
  const list = visibleRuntimes(runtimes ?? [])
  if (list.length === 0) return null

  const healthy = list.filter((r) => r.status !== "unhealthy")
  const unhealthy = list.filter((r) => r.status === "unhealthy")
  const items = healthy.length === 0
    ? unhealthy.map((r) => <RuntimeChip key={r.id} runtime={r} machineName={machineName} />)
    : [
        ...healthy.map((runtime) => (
          <RuntimeChip
            key={runtime.id}
            runtime={runtime}
            machineId={machineId}
            machineName={machineName}
            machineOnline={machineOnline}
            machineCapabilities={machineCapabilities}
            latestVersion={latestVersions?.[runtime.id]}
            updateState={getRuntimeUpdateEntry(updateStates, machineId, runtime.id, latestVersions?.[runtime.id])}
            onTriggerRuntimeUpdate={onTriggerRuntimeUpdate}
          />
        )),
        ...(unhealthy.length > 0
          ? [<UnhealthyRuntimesDisclosure key="__unavailable__" runtimes={unhealthy} machineName={machineName} />]
          : []),
      ]
  return <div className="mt-1 flex flex-wrap items-center gap-2">{items}</div>
}

function runtimeStickerTilt(name: string): CSSProperties {
  let hash = 2166136261
  for (const ch of name) hash = Math.imul(hash ^ ch.charCodeAt(0), 16777619) >>> 0
  const angle = (hash & 1 ? -1 : 1) * (0.5 + ((hash >>> 1) % 16) / 10)
  return { "--runtime-badge-tilt": `${angle.toFixed(1)}deg` } as CSSProperties
}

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
}: {
  runtime: CommunityMachineRuntime
  machineName?: string
  stickerStyle: CSSProperties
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
            <CircleAlert className="size-3 shrink-0" aria-hidden />
            <span className="truncate font-medium">{label}</span>
          </Badge>
        }
      />
      <PopoverContent side="bottom" align="start" className="w-80 max-w-[calc(var(--app-safe-width)-2rem)] p-4">
        <div className="flex flex-col gap-3">
          <div className="flex flex-col gap-1">
            <PopoverTitle className="text-sm font-medium text-foreground">{label} isn&apos;t ready</PopoverTitle>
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
          <Button type="button" variant="outline" className="w-full gap-1.5" onClick={() => void copyFixPrompt()}>
            {copied ? <Check className="size-3.5" aria-hidden /> : <Copy className="size-3.5" aria-hidden />}
            {copied ? "Copied fix prompt" : "Copy fix prompt for your AI agent"}
          </Button>
        </div>
      </PopoverContent>
    </Popover>
  )
}

function RuntimeChip(props: {
  runtime: CommunityMachineRuntime
  machineId?: string
  machineName?: string
  machineOnline?: boolean
  machineCapabilities?: readonly string[]
  latestVersion?: string | null
  updateState?: RuntimeUpdateEntry
  onTriggerRuntimeUpdate?: (input: RuntimeUpdateTarget) => void | Promise<void>
}) {
  const stickerStyle = runtimeStickerTilt(runtimeLabel(props.runtime.id))
  if (props.runtime.status === "unhealthy") {
    return (
      <UnhealthyRuntimePopoverChip
        runtime={props.runtime}
        machineName={props.machineName}
        stickerStyle={stickerStyle}
      />
    )
  }
  return (
    <HealthyRuntimePopoverChip
      {...props}
      stickerStyle={stickerStyle}
      onTriggerUpdate={props.onTriggerRuntimeUpdate}
    />
  )
}
