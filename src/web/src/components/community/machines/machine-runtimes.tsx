"use client"

import { useState, type CSSProperties } from "react"
import { hasNewerSemver, type CommunityMachineRuntime } from "@alook/shared"
import { ArrowUp, Check, ChevronDown, CircleAlert, Copy, Loader2 } from "@/components/icons/lucide"
import { ProviderLogo } from "@/components/brand/provider-logo"
import { Popover, PopoverContent, PopoverTitle, PopoverTrigger } from "@/components/ui/popover"
import { Button } from "@/components/ui/button"
import { Badge } from "@/components/ui/badge"
import { toast } from "sonner"
import { copyTextToClipboard } from "@/lib/clipboard"
import { cn } from "@/lib/utils"
import { runtimeLabel, visibleRuntimes } from "@/lib/community/bots/runtime-label"
import { buildRuntimeFixPrompt } from "@/lib/community/fix-prompt"
import {
  canTriggerOneClickRuntimeUpdate,
  formatInstallMethodLabel,
  formatRuntimeVersion,
  getRuntimeUpdateEntry,
  isRuntimeUpdateEntryExpired,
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
  onClearCompletedUpdate,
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
  onClearCompletedUpdate?: (machineId: string, runtimeId: string) => void
}) {
  const label = runtimeLabel(runtime.id)
  const currentVersionLabel = formatRuntimeVersion(runtime.version)
  const latestVersionLabel = formatRuntimeVersion(latestVersion)
  const isAppManaged = runtime.updateCapability === "app_managed"
  const supportsAutoUpdate = canTriggerOneClickRuntimeUpdate(runtime, {
    machineOnline,
    capabilities: machineCapabilities,
  })
  const effectiveUpdateState = isRuntimeUpdateEntryExpired(updateState, latestVersion)
    ? undefined
    : updateState
  const hasUpdate = supportsAutoUpdate && hasNewerSemver(runtime.version, latestVersion)
  const status = supportsAutoUpdate ? (effectiveUpdateState?.status ?? "idle") : "idle"
  const isQueued = status === "queued"
  const isUpdating = status === "updating"
  const isBusy = isQueued || isUpdating
  const isSucceeded = status === "succeeded"
  const isFailed = status === "failed"
  const showUpdateDot = hasUpdate && !isBusy && !isSucceeded && !isFailed

  const canOneClick = supportsAutoUpdate && Boolean(machineId) && Boolean(onTriggerUpdate)
  const installMethodCaption = !isAppManaged
    ? formatInstallMethodLabel(runtime.installMethod)
    : null
  const succeededVersionLabel =
    formatRuntimeVersion(effectiveUpdateState?.newVersion ?? runtime.version ?? latestVersion)

  const ariaLabel = isUpdating
    ? `${label} — updating`
    : isQueued
      ? `${label} — update queued`
      : isFailed
        ? `${label} — update failed`
        : showUpdateDot && latestVersionLabel
          ? `${label}${currentVersionLabel ? ` ${currentVersionLabel}` : ""} — update available to ${latestVersionLabel}`
          : currentVersionLabel
            ? `${label} ${currentVersionLabel}`
            : label

  const handleOpenChange = (open: boolean) => {
    if (!open && isSucceeded && machineId) {
      onClearCompletedUpdate?.(machineId, runtime.id)
    }
  }

  const handleTrigger = () => {
    if (!machineId || !onTriggerUpdate || isBusy) return
    void onTriggerUpdate({
      machineId,
      runtimeId: runtime.id,
      previousVersion: runtime.version,
    })
  }

  return (
    <Popover onOpenChange={handleOpenChange}>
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
            ) : showUpdateDot ? (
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
                <span>
                  {succeededVersionLabel
                    ? `Updated to ${succeededVersionLabel}`
                    : "Updated"}
                </span>
              </p>
            ) : hasUpdate && currentVersionLabel && latestVersionLabel ? (
              <p className="font-mono text-xs text-muted-foreground">
                <span>{currentVersionLabel}</span>
                <span aria-hidden className="mx-1.5 text-warning">→</span>
                <span className="font-medium text-foreground">{latestVersionLabel}</span>
              </p>
            ) : currentVersionLabel ? (
              <p className="text-xs text-muted-foreground">
                <span className="font-mono">{currentVersionLabel}</span>
                {supportsAutoUpdate ? <span> · Up to date</span> : null}
              </p>
            ) : (
              <p className="text-xs text-muted-foreground">
                Installed on {machineName || "this computer"}
              </p>
            )}
            {installMethodCaption ? (
              <p className="text-xs text-muted-foreground">{installMethodCaption}</p>
            ) : null}
          </div>

          {isBusy ? (
            <Button
              type="button"
              size="sm"
              disabled
              className="w-full gap-1.5"
              data-testid={machineId ? tid.machineRuntimeUpdateButton(machineId, runtime.id) : undefined}
            >
              <Loader2 className="size-3.5 animate-spin" aria-hidden />
              {isQueued ? "Queued…" : "Updating…"}
            </Button>
          ) : isFailed ? (
            <div className="flex flex-col gap-2">
              <p className="rounded-md border border-destructive/20 bg-destructive/5 px-2.5 py-2 text-xs leading-relaxed wrap-anywhere text-destructive">
                {effectiveUpdateState?.errorMessage || "Couldn’t complete the update."}
              </p>
              {canOneClick ? (
                <Button
                  type="button"
                  variant="secondary"
                  size="sm"
                  className="w-full"
                  data-testid={machineId ? tid.machineRuntimeUpdateButton(machineId, runtime.id) : undefined}
                  onClick={handleTrigger}
                >
                  Try again
                </Button>
              ) : null}
            </div>
          ) : isAppManaged ? (
            <p className="text-xs text-muted-foreground">Managed by its desktop app</p>
          ) : hasUpdate && !isSucceeded && canOneClick ? (
            <Button
              type="button"
              size="sm"
              className="w-full gap-1.5"
              data-testid={machineId ? tid.machineRuntimeUpdateButton(machineId, runtime.id) : undefined}
              onClick={handleTrigger}
            >
              <ArrowUp className="size-3.5" aria-hidden />
              Update
            </Button>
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
  onClearCompletedRuntimeUpdate,
}: {
  runtimes: CommunityMachineRuntime[] | undefined
  machineId?: string
  machineName?: string
  machineOnline?: boolean
  machineCapabilities?: readonly string[]
  latestVersions?: Readonly<Record<string, string | null>>
  updateStates?: RuntimeUpdateStateMap
  onTriggerRuntimeUpdate?: (input: RuntimeUpdateTarget) => void | Promise<void>
  onClearCompletedRuntimeUpdate?: (machineId: string, runtimeId: string) => void
}) {
  // Nullish guard — a legacy CommunityMachineSummary cached client-side may
  // still be missing this field. Do not throw; render nothing.
  const list = visibleRuntimes(runtimes ?? [])
  if (list.length === 0) return null

  const healthy = list.filter((r) => r.status !== "unhealthy")
  const unhealthy = list.filter((r) => r.status === "unhealthy")
  const renderHealthy = (runtime: CommunityMachineRuntime) => (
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
      onClearCompletedRuntimeUpdate={onClearCompletedRuntimeUpdate}
    />
  )
  const items =
    healthy.length === 0
      ? unhealthy.map((r) => <RuntimeChip key={r.id} runtime={r} machineName={machineName} />)
      : [
          ...healthy.map(renderHealthy),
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

function RuntimeChip({
  runtime,
  machineId,
  machineName,
  machineOnline,
  machineCapabilities,
  latestVersion,
  updateState,
  onTriggerRuntimeUpdate,
  onClearCompletedRuntimeUpdate,
}: {
  runtime: CommunityMachineRuntime
  machineId?: string
  machineName?: string
  machineOnline?: boolean
  machineCapabilities?: readonly string[]
  latestVersion?: string | null
  updateState?: RuntimeUpdateEntry
  onTriggerRuntimeUpdate?: (input: RuntimeUpdateTarget) => void | Promise<void>
  onClearCompletedRuntimeUpdate?: (machineId: string, runtimeId: string) => void
}) {
  const unhealthy = runtime.status === "unhealthy"
  const stickerStyle = runtimeStickerTilt(runtimeLabel(runtime.id))

  if (unhealthy) {
    const chipInner = (
      <>
        <CircleAlert className="size-3 shrink-0" aria-hidden />
        <span className="truncate font-medium">{runtimeLabel(runtime.id)}</span>
      </>
    )
    return (
      <UnhealthyRuntimePopoverChip
        runtime={runtime}
        machineName={machineName}
        stickerStyle={stickerStyle}
        chipInner={chipInner}
      />
    )
  }

  return (
    <HealthyRuntimePopoverChip
      runtime={runtime}
      machineId={machineId}
      machineName={machineName}
      machineOnline={machineOnline}
      machineCapabilities={machineCapabilities}
      latestVersion={latestVersion}
      updateState={updateState}
      stickerStyle={stickerStyle}
      onTriggerUpdate={onTriggerRuntimeUpdate}
      onClearCompletedUpdate={onClearCompletedRuntimeUpdate}
    />
  )
}
