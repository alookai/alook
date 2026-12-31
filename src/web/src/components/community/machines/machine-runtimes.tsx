"use client"

import { common_state_copied } from "#paraglide/messages/common_state_copied"
import {
  community_machines_runtimes_copied_fix_prompt,
} from "#paraglide/messages/community_machines_runtimes_copied_fix_prompt"
import {
  community_machines_runtimes_copy_agent_fix_prompt,
} from "#paraglide/messages/community_machines_runtimes_copy_agent_fix_prompt"
import {
  community_machines_runtimes_hide_unavailable,
} from "#paraglide/messages/community_machines_runtimes_hide_unavailable"
import {
  community_machines_runtimes_more_unavailable,
} from "#paraglide/messages/community_machines_runtimes_more_unavailable"
import {
  community_machines_runtimes_requesting,
} from "#paraglide/messages/community_machines_runtimes_requesting"
import {
  community_machines_runtimes_restart_alook,
} from "#paraglide/messages/community_machines_runtimes_restart_alook"
import {
  community_machines_runtimes_unavailable_fix_aria,
} from "#paraglide/messages/community_machines_runtimes_unavailable_fix_aria"
import { community_machines_state_restarting } from "#paraglide/messages/community_machines_state_restarting"
import { community_shell_daemon_update_action } from "#paraglide/messages/community_shell_daemon_update_action"
import {
  community_machines_runtime_accounts_count_aria,
} from "#paraglide/messages/community_machines_runtime_accounts_count_aria"
import { community_machines_runtime_app_managed } from "#paraglide/messages/community_machines_runtime_app_managed"
import {
  community_machines_runtime_copy_update_command,
} from "#paraglide/messages/community_machines_runtime_copy_update_command"
import { community_bots_runtime_empty_hint } from "#paraglide/messages/community_bots_runtime_empty_hint"
import {
  community_machines_runtime_installed_on_prefix,
} from "#paraglide/messages/community_machines_runtime_installed_on_prefix"
import {
  community_machines_runtime_not_ready_body_default,
} from "#paraglide/messages/community_machines_runtime_not_ready_body_default"
import {
  community_machines_runtime_not_ready_body_named,
} from "#paraglide/messages/community_machines_runtime_not_ready_body_named"
import {
  community_machines_runtime_not_ready_title,
} from "#paraglide/messages/community_machines_runtime_not_ready_title"
import {
  community_machines_runtime_technical_details,
} from "#paraglide/messages/community_machines_runtime_technical_details"
import { community_machines_runtime_up_to_date } from "#paraglide/messages/community_machines_runtime_up_to_date"
import {
  community_machines_runtime_update_available_aria,
} from "#paraglide/messages/community_machines_runtime_update_available_aria"
import { community_machines_this_computer } from "#paraglide/messages/community_machines_this_computer"
import { community_messages_copy_failed } from "#paraglide/messages/community_messages_copy_failed"
import { useState, type CSSProperties } from "react"
import {
  hasNewerSemver,
  resolveMachineAccountPoolId,
  type CommunityMachineRuntime,
  type MachineAccountPoolState,
} from "@alook/shared"
import { ArrowUp, Check, ChevronDown, CircleAlert, Copy, RefreshCw } from "@/components/icons/lucide"
import { ProviderLogo } from "@/components/brand/provider-logo"
import { Popover, PopoverContent, PopoverTitle, PopoverTrigger } from "@/components/ui/popover"
import { ScrollArea } from "@/components/ui/scroll-area"
import { Alert } from "@/components/ui/alert"
import { Button } from "@/components/ui/button"
import { Spinner } from "@/components/ui/spinner"
import { IconButton } from "@/components/ui/icon-button"
import { Badge } from "@/components/ui/badge"
import { useIsMobile } from "@/hooks/use-mobile"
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
  type RuntimeUpdateTarget,
} from "@/lib/community/bots/runtime-updates"
import { overlayLoad } from "@/lib/overlay-load"
import { createPreloadableLazy } from "@/lib/preloadable-lazy"
import { tid } from "@/lib/community/testids"
import { hasPoolAttention, type MachineAccountPoolActions } from "@/lib/community/ws/machine-accounts-events"

const MachineRuntimeAccountsSection = createPreloadableLazy(
  () => import("./machine-runtime-accounts").then((m) => m.MachineRuntimeAccountsSection),
).Component
Object.assign(MachineRuntimeAccountsSection, { displayName: "MachineRuntimeAccountsSection" })

const chipBase = "h-auto max-w-52 gap-2 px-2 py-1 text-xs"

export function HealthyRuntimePopoverChip({
  runtime, machineId, machineName, machineOnline = false, machineCapabilities, latestVersion,
  stickerStyle, onTriggerUpdate, accountsPool, accountsActions, accountsBusy = false,
  accountsError, accountsUnavailableNotice, onOpenAccounts, onOpenMobileAccounts,
}: {
  runtime: CommunityMachineRuntime
  machineId?: string
  machineName?: string
  machineOnline?: boolean
  machineCapabilities?: readonly string[]
  latestVersion?: string | null
  stickerStyle: CSSProperties
  onTriggerUpdate?: (input: RuntimeUpdateTarget) => unknown | Promise<unknown>
  accountsPool?: MachineAccountPoolState
  accountsActions?: MachineAccountPoolActions
  accountsBusy?: boolean
  accountsError?: string
  accountsUnavailableNotice?: string
  onOpenAccounts?: () => unknown | Promise<unknown>
  onOpenMobileAccounts?: (runtimeId: string) => void
}) {
  const [open, setOpen] = useState(false)
  const [isPending, setIsPending] = useState(false)
  const [copiedCmd, setCopiedCmd] = useState(false)
  const isMobile = useIsMobile()
  const label = runtimeLabel(runtime.id)
  const currentLabel = formatRuntimeVersion(runtime.version)
  const latestLabel = formatRuntimeVersion(latestVersion)
  const isAppManaged = runtime.updateCapability === "app_managed"
  const supportsAuto = canTriggerOneClickRuntimeUpdate(runtime, { machineOnline, capabilities: machineCapabilities })
  const hasUpdate = supportsAuto && hasNewerSemver(runtime.version, latestVersion)
  const manualCommand = canShowManualRuntimeUpdate(runtime, { machineOnline })
    ? getManualRuntimeUpdateCommand(runtime.id, runtime.installMethod)
    : null
  const hasManualUpdate = Boolean(manualCommand) && hasNewerSemver(runtime.version, latestVersion)
  const canClick = supportsAuto && Boolean(machineId) && Boolean(onTriggerUpdate)
  const methodCaption = !isAppManaged ? formatInstallMethodLabel(runtime.installMethod) : null
  const accountCount = resolveMachineAccountPoolId(runtime.id) ? (accountsPool?.accounts.length ?? 0) : 0
  const hasMultipleAccounts = accountCount >= 2
  const hasAccountsPanel = Boolean(accountsPool) && hasMultipleAccounts
  const hasAccountWarning = hasMultipleAccounts && hasPoolAttention(accountsPool)

  const copyManualCommand = async () => {
    if (!manualCommand) return
    try {
      await copyTextToClipboard(manualCommand)
      setCopiedCmd(true)
    } catch {
      toast.error(community_messages_copy_failed())
    }
  }

  const runtimeNameWithVersion = currentLabel ? `${label} ${currentLabel}` : label
  const baseAriaLabel = hasUpdate && latestLabel
    ? community_machines_runtime_update_available_aria({
        name: runtimeNameWithVersion,
        version: latestLabel,
      })
    : runtimeNameWithVersion
  const ariaLabel = hasMultipleAccounts
    ? community_machines_runtime_accounts_count_aria({ name: baseAriaLabel, count: accountCount })
    : baseAriaLabel

  const handleTrigger = async () => {
    if (!machineId || !onTriggerUpdate || isPending) return
    setIsPending(true)
    try {
      const result = await onTriggerUpdate({ machineId, runtimeId: runtime.id })
      if (result !== false) setOpen(false)
    } finally {
      setIsPending(false)
    }
  }
  const btnTestId = machineId ? tid.machineRuntimeUpdateButton(machineId, runtime.id) : undefined

  const handleOpenChange = (nextOpen: boolean, details?: { reason?: string }) => {
    if (!nextOpen && hasAccountsPanel && details?.reason === "focus-out") return
    setOpen(nextOpen)
    if (nextOpen && hasAccountsPanel) void onOpenAccounts?.()
    if (!nextOpen) setCopiedCmd(false)
  }

  const versionAndUpdateHeader = (
    <div className="flex flex-col gap-2.5">
      <div className="flex flex-col gap-1">
        <div className="flex items-center justify-between gap-2">
          <div className="flex min-w-0 items-center gap-2">
            <ProviderLogo provider={runtime.id} className="size-4 shrink-0" />
            <PopoverTitle className="truncate text-sm font-semibold text-foreground">{label}</PopoverTitle>
          </div>
          {hasAccountsPanel && currentLabel && !hasUpdate && !hasManualUpdate ? (
            <span className="shrink-0 font-mono text-xs text-muted-foreground tabular-nums">{currentLabel}</span>
          ) : null}
        </div>
        {(hasUpdate || hasManualUpdate) && currentLabel && latestLabel ? (
          <p className="font-mono text-xs text-muted-foreground">
            <span>{currentLabel}</span>
            <span aria-hidden className="mx-1.5 text-warning">→</span>
            <span className="font-medium text-foreground">{latestLabel}</span>
          </p>
        ) : currentLabel && !hasAccountsPanel ? (
          <p className="text-xs text-muted-foreground">
            <span className="font-mono">{currentLabel}</span>
            {supportsAuto && Boolean(latestLabel) ? (
              <span>{` · ${community_machines_runtime_up_to_date()}`}</span>
            ) : null}
          </p>
        ) : !currentLabel ? (
          <p className="text-xs text-muted-foreground">
            <span>{community_machines_runtime_installed_on_prefix()}</span>{" "}
            {machineName ? (
              <span className="font-medium text-foreground">{machineName}</span>
            ) : (
              <span>{community_machines_this_computer()}</span>
            )}
          </p>
        ) : null}
        {hasAccountsPanel ? (
          (supportsAuto && Boolean(latestLabel) && !hasUpdate) || methodCaption ? (
            <p className="text-xs text-muted-foreground">
              {[
                supportsAuto && Boolean(latestLabel) && !hasUpdate
                  ? community_machines_runtime_up_to_date()
                  : null,
                methodCaption,
              ].filter(Boolean).join(" · ")}
            </p>
          ) : null
        ) : methodCaption ? (
          <p className="text-xs text-muted-foreground">{methodCaption}</p>
        ) : null}
      </div>

      {isAppManaged ? (
        <p className="text-xs text-muted-foreground">{community_machines_runtime_app_managed()}</p>
      ) : hasUpdate && canClick ? (
        <Button
          type="button"
          size="sm"
          disabled={isPending}
          className="w-full gap-1.5"
          data-testid={btnTestId}
          onClick={() => void handleTrigger()}
        >
          {isPending ? <Spinner size="sm" /> : <ArrowUp className="size-3.5" aria-hidden />}
          <span>
            {isPending ? community_machines_runtimes_requesting() : community_shell_daemon_update_action()}
          </span>
        </Button>
      ) : hasManualUpdate && manualCommand ? (
        <div className="flex items-center gap-1.5 rounded-md border border-border bg-muted/50 px-2.5 py-1.5">
          <code className="min-w-0 flex-1 truncate font-mono text-xs text-foreground">{manualCommand}</code>
          <IconButton
            type="button"
            variant="ghost"
            size="icon-xs"
            tooltip={copiedCmd ? common_state_copied() : community_machines_runtime_copy_update_command()}
            aria-label={community_machines_runtime_copy_update_command()}
            onClick={() => void copyManualCommand()}
          >
            {copiedCmd ? <Check className="size-3.5" aria-hidden /> : <Copy className="size-3.5" aria-hidden />}
          </IconButton>
        </div>
      ) : null}
    </div>
  )

  const chipContent = (
    <>
      <ProviderLogo provider={runtime.id} className="size-3.5 shrink-0" />
      <span className="truncate font-medium">{label}</span>
      {hasMultipleAccounts ? (
        <span aria-hidden="true" data-slot="runtime-account-count" className="shrink-0 font-mono text-xs font-medium text-muted-foreground tabular-nums">
          {accountCount}
        </span>
      ) : null}
      {hasUpdate || hasAccountWarning ? (
        <span aria-hidden data-slot={hasUpdate ? "runtime-update-dot" : "runtime-account-dot"} className="size-1.5 shrink-0 rounded-full bg-warning" />
      ) : null}
    </>
  )

  const chipClassName = cn(
    chipBase,
    "cursor-pointer transition-colors",
    "focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring focus-visible:ring-offset-2",
  )

  if (isMobile && hasAccountsPanel && onOpenMobileAccounts) {
    return (
      <Badge
        variant="ghost"
        style={stickerStyle}
        data-machine-runtime
        data-testid={machineId ? tid.machineRuntimeChip(machineId, runtime.id) : undefined}
        render={<button type="button" onClick={() => onOpenMobileAccounts(runtime.id)} />}
        aria-label={ariaLabel}
        className={chipClassName}
      >
        {chipContent}
      </Badge>
    )
  }

  return (
    <Popover open={open} onOpenChange={handleOpenChange}>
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
            className={chipClassName}
          >
            {chipContent}
          </Badge>
        }
      />
      <PopoverContent
        side="bottom"
        align="start"
        collisionPadding={16}
        initialFocus={false}
        data-testid={machineId ? tid.machineRuntimePopover(machineId, runtime.id) : undefined}
        className={cn(
          hasAccountsPanel
            ? "flex max-h-[min(42rem,calc(var(--app-overlay-safe-height)-2rem))] w-88 max-w-[calc(var(--app-safe-width)-2rem)] flex-col overflow-hidden p-0"
            : "w-[min(17.5rem,280px,calc(var(--app-safe-width)-2rem))] p-4",
        )}
      >
        {hasAccountsPanel && accountsPool ? (
          <ScrollArea
            className="flex min-h-0 flex-1 flex-col"
            viewportClassName="min-h-0 flex-1 overflow-x-hidden overflow-y-auto scroll-fade-y scroll-fade-4"
            contentClassName="flex flex-col gap-3.5 p-4"
          >
            <div>{versionAndUpdateHeader}</div>
            <MachineRuntimeAccountsSection
              loadControl={overlayLoad(() => setOpen(false), open)}
              machineId={machineId}
              runtimeId={runtime.id}
              pool={accountsPool}
              actions={accountsActions}
              machineOnline={machineOnline}
              busy={accountsBusy}
              error={accountsError}
              unavailableNotice={accountsUnavailableNotice}
            />
          </ScrollArea>
        ) : (
          versionAndUpdateHeader
        )}
      </PopoverContent>
    </Popover>
  )
}

function UnhealthyRuntimesDisclosure({ runtimes, machineName }: { runtimes: CommunityMachineRuntime[]; machineName?: string }) {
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
        {expanded
          ? community_machines_runtimes_hide_unavailable()
          : community_machines_runtimes_more_unavailable({ count: runtimes.length })}
      </button>
    </>
  )
}

export function MachineRuntimes({
  runtimes, machineId, machineName, machineOnline, machineCapabilities, latestVersions,
  onTriggerRuntimeUpdate, getRuntimePool, getRuntimePoolActions, accountsBusy = false,
  accountsError, accountsUnavailableNotice, onOpenAccounts, onOpenMobileAccounts,
  onRefresh, refreshing = false, suppressEmptyNotice = false,
}: {
  runtimes: CommunityMachineRuntime[] | undefined
  machineId?: string
  machineName?: string
  machineOnline?: boolean
  machineCapabilities?: readonly string[]
  latestVersions?: Readonly<Record<string, string | null>>
  onTriggerRuntimeUpdate?: (input: RuntimeUpdateTarget) => unknown | Promise<unknown>
  getRuntimePool?: (runtimeId: string) => MachineAccountPoolState | undefined
  getRuntimePoolActions?: (runtimeId: string) => MachineAccountPoolActions | undefined
  accountsBusy?: boolean
  accountsError?: string
  accountsUnavailableNotice?: string
  onOpenAccounts?: () => unknown | Promise<unknown>
  onOpenMobileAccounts?: (runtimeId: string) => void
  onRefresh?: () => void
  refreshing?: boolean
  suppressEmptyNotice?: boolean
}) {
  const list = visibleRuntimes(runtimes ?? [])
  if (list.length === 0) {
    if (machineOnline === true && Array.isArray(runtimes) && !suppressEmptyNotice) {
      return (
        <Alert
          variant="warning"
          compact
          role={false}
          data-slot="machine-runtimes-empty"
          className="mt-1.5"
          action={onRefresh ? (
            <Button
              type="button"
              variant="outline"
              size="sm"
              loading={refreshing}
              loadingText={community_machines_state_restarting()}
              className="min-h-11 shrink-0 gap-1.5 sm:min-h-7"
              onClick={onRefresh}
            >
              <RefreshCw aria-hidden="true" className="size-3" />
              <span>{community_machines_runtimes_restart_alook()}</span>
            </Button>
          ) : undefined}
        >
          {community_bots_runtime_empty_hint()}
        </Alert>
      )
    }
    return null
  }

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
            onTriggerRuntimeUpdate={onTriggerRuntimeUpdate}
            accountsPool={getRuntimePool?.(runtime.id)}
            accountsActions={getRuntimePoolActions?.(runtime.id)}
            accountsBusy={accountsBusy}
            accountsError={accountsError}
            accountsUnavailableNotice={accountsUnavailableNotice}
            onOpenAccounts={onOpenAccounts}
            onOpenMobileAccounts={onOpenMobileAccounts}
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
  const fixPrompt = buildRuntimeFixPrompt({ runtimeLabel: label, runtimeId: runtime.id, machineName, error: runtime.lastError })

  const copyFixPrompt = async () => {
    try {
      await copyTextToClipboard(fixPrompt)
      setCopied(true)
    } catch {
      toast.error(community_messages_copy_failed())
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
            aria-label={community_machines_runtimes_unavailable_fix_aria({ label })}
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
      <PopoverContent side="bottom" align="start" collisionPadding={16} className="w-[min(20rem,320px,calc(var(--app-safe-width)-2rem))] p-4">
        <div className="flex flex-col gap-3">
          <div className="flex flex-col gap-1">
            <PopoverTitle className="text-sm font-medium text-foreground">
              {community_machines_runtime_not_ready_title({ runtime: label })}
            </PopoverTitle>
            <p className="text-xs leading-relaxed text-muted-foreground">
              {machineName
                ? community_machines_runtime_not_ready_body_named({ runtime: label, machine: machineName })
                : community_machines_runtime_not_ready_body_default({ runtime: label })}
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
                {community_machines_runtime_technical_details()}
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
            <span>
              {copied
                ? community_machines_runtimes_copied_fix_prompt()
                : community_machines_runtimes_copy_agent_fix_prompt()}
            </span>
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
  onTriggerRuntimeUpdate?: (input: RuntimeUpdateTarget) => unknown | Promise<unknown>
  accountsPool?: MachineAccountPoolState
  accountsActions?: MachineAccountPoolActions
  accountsBusy?: boolean
  accountsError?: string
  accountsUnavailableNotice?: string
  onOpenAccounts?: () => unknown | Promise<unknown>
  onOpenMobileAccounts?: (runtimeId: string) => void
}) {
  const stickerStyle = runtimeStickerTilt(runtimeLabel(props.runtime.id))
  if (props.runtime.status === "unhealthy") {
    return <UnhealthyRuntimePopoverChip runtime={props.runtime} machineName={props.machineName} stickerStyle={stickerStyle} />
  }
  return <HealthyRuntimePopoverChip {...props} stickerStyle={stickerStyle} onTriggerUpdate={props.onTriggerRuntimeUpdate} />
}
