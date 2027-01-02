"use client"

import * as m from "#paraglide/messages"
import { getLocale } from "#paraglide/runtime"
import { common_state_copied } from "#paraglide/messages/common_state_copied"
import { common_status_online } from "#paraglide/messages/common_status_online"
import {
  community_bots_local_triggers_delete_action,
} from "#paraglide/messages/community_bots_local_triggers_delete_action"
import { community_machines_card_copy_fix_prompt } from "#paraglide/messages/community_machines_card_copy_fix_prompt"
import {
  community_settings_computer_use_checking,
} from "#paraglide/messages/community_settings_computer_use_checking"
import {
  community_shell_daemon_update_status_offline,
} from "#paraglide/messages/community_shell_daemon_update_status_offline"
import { community_machines_action_reconnect } from "#paraglide/messages/community_machines_action_reconnect"
import { community_machines_actions_label } from "#paraglide/messages/community_machines_actions_label"
import { community_machines_menu_disconnect } from "#paraglide/messages/community_machines_menu_disconnect"
import { community_machines_menu_install_update } from "#paraglide/messages/community_machines_menu_install_update"
import { community_machines_protection_badge_not } from "#paraglide/messages/community_machines_protection_badge_not"
import {
  community_machines_protection_badge_ok_aria,
} from "#paraglide/messages/community_machines_protection_badge_ok_aria"
import { community_machines_protection_tip_ok } from "#paraglide/messages/community_machines_protection_tip_ok"
import {
  community_machines_protection_tip_unpinned,
} from "#paraglide/messages/community_machines_protection_tip_unpinned"
import {
  community_machines_protection_tip_update,
} from "#paraglide/messages/community_machines_protection_tip_update"
import { community_machines_accounts_dialog_title } from "#paraglide/messages/community_machines_accounts_dialog_title"
import { community_machines_action_restart } from "#paraglide/messages/community_machines_action_restart"
import {
  community_machines_pair_copy_command_tooltip,
} from "#paraglide/messages/community_machines_pair_copy_command_tooltip"
import { community_machines_rebind_desc } from "#paraglide/messages/community_machines_rebind_desc"
import { community_machines_rebind_title } from "#paraglide/messages/community_machines_rebind_title"
import { community_machines_runtime_error_detail } from "#paraglide/messages/community_machines_runtime_error_detail"
import { community_machines_runtime_error_title } from "#paraglide/messages/community_machines_runtime_error_title"
import { community_machines_state_disconnecting } from "#paraglide/messages/community_machines_state_disconnecting"
import { community_machines_state_reconnecting } from "#paraglide/messages/community_machines_state_reconnecting"
import { community_machines_state_restarting } from "#paraglide/messages/community_machines_state_restarting"
import { errors_updating } from "#paraglide/messages/errors_updating"
import { PresenceStatus } from "../presence-status"
import { useMemo, useState, useSyncExternalStore, type ReactNode } from "react"
import { ArrowUp, Check, Copy, Monitor, MoreVertical, Shield, ShieldAlert } from "@/components/icons/lucide"
import { isPresenceOnline, resolveMachineAccountPoolId } from "@alook/shared"
import { isDesktop, isTauri } from "@alook/shared/mode"
import { OWNER_ED25519_PUBKEY_RE } from "@alook/shared/owner-auth"
import { Badge } from "@/components/ui/badge"
import { Card } from "@/components/ui/card"
import { Alert } from "@/components/ui/alert"
import { Button } from "@/components/ui/button"
import { Spinner } from "@/components/ui/spinner"
import { Tooltip, TooltipTrigger, TooltipContent } from "@/components/ui/tooltip"
import { useHoverCapable } from "@/hooks/use-hover-capable"
import { useTransientState } from "@/hooks/use-transient-state"
import {
  DropdownMenu,
  DropdownMenuTrigger,
  DropdownMenuContent,
  DropdownMenuItem,
} from "@/components/ui/dropdown-menu"
import { toast } from "sonner"
import { trackAnalyticsEvent } from "@/lib/analytics-foundation"
import { cn } from "@/lib/utils"
import { copyTextToClipboard } from "@/lib/clipboard"
import { timeAgo } from "@/lib/time"
import { machineName } from "@/lib/community/bots/machine-name"
import { runtimeLabel } from "@/lib/community/bots/runtime-label"
import { buildRuntimeFixPrompt } from "@/lib/community/fix-prompt"
import { useOptionalCommunityDbRegistry } from "@/lib/community-db/projections"
import { tid } from "@/lib/community/testids"
import {
  getAccountProtectionEnabled,
  getDesktopRole,
  subscribeAccountProtection,
} from "@/lib/owner-auth/egress-stub"
import {
  getUpgradableRuntimeIds,
  type MachineWithOptionalCapabilities,
  type RuntimeUpdateTarget,
} from "@/lib/community/bots/runtime-updates"
import {
  hasMachineAccountsCapability,
  useMachineAccounts,
  type UseMachineAccountsResult,
} from "@/hooks/community/use-machine-accounts"
import type { VerifiedOwnerRoot } from "@/hooks/community/use-owner-security-inventory"
import {
  useRemoteBotApproval,
  type RemoteBotApprovalState,
  type StartRemoteBotApprovalFn,
} from "@/hooks/community/use-remote-bot-approval"
import { overlayLoad } from "@/lib/overlay-load"
import { createPreloadableLazy } from "@/lib/preloadable-lazy"
import { useCommunityPreviewNavigation } from "../shell/community-preview-navigation"
import { MachineRuntimes } from "./machine-runtimes"
import { RemoteBotApprovalAlert } from "./remote-bot-approval-alert"

const MachineAccountsDialog = createPreloadableLazy(
  () => import("./machine-runtime-accounts").then((mod) => mod.MachineAccountsDialog),
).Component
Object.assign(MachineAccountsDialog, { displayName: "MachineAccountsDialog" })

function MachineCardFrame({ children }: { children: ReactNode }) {
  return <Card data-shell="jewel-case" className="flex flex-col gap-3 p-4">{children}</Card>
}

function formatMachinePlatform(platform?: string | null, arch?: string | null): string {
  const os = platform === "darwin" ? "macOS" : platform === "win32" ? "Windows" : platform === "linux" ? "Linux" : platform || ""
  const cpu = platform === "darwin" && arch === "arm64"
    ? m.community_machines_platform_apple_silicon()
    : arch === "x64"
      ? m.community_machines_platform_intel_x64()
      : arch || ""
  return [os, cpu].filter(Boolean).join(" · ")
}

const SAFE_MACHINE_ID_RE = /^[A-Za-z0-9][A-Za-z0-9_-]{0,127}$/

export function buildOwnerRebindCommand(machineId: string, ownerRootPubKey: string): string | null {
  const cleanId = machineId.trim()
  const cleanPubKey = ownerRootPubKey.trim()
  if (!SAFE_MACHINE_ID_RE.test(cleanId) || !OWNER_ED25519_PUBKEY_RE.test(cleanPubKey)) return null
  return `npx --yes @alook/daemon@latest daemon trust-owner --id ${cleanId} -- ${cleanPubKey}`
}

interface MachineCardProps {
  machine: MachineWithOptionalCapabilities
  onDelete: () => void
  onReconnect: () => void
  reconnecting?: boolean
  onUpdate?: () => void
  updating?: boolean
  onStop?: () => void
  stopping?: boolean
  onRefresh?: () => void
  refreshing?: boolean
  suppressEmptyRuntimeNotice?: boolean
  verifiedOwnerRoot?: VerifiedOwnerRoot | null
  isLocalMachine?: boolean
  canApproveRemoteBot?: boolean
  onBotApproved?: () => void
  startRemoteBotApproval?: StartRemoteBotApprovalFn
  initialRemoteBotApproval?: RemoteBotApprovalState
  latestRuntimeVersions?: Readonly<Record<string, string | null>>
  onTriggerRuntimeUpdate?: (input: RuntimeUpdateTarget) => unknown | Promise<unknown>
  onTriggerMachineRuntimeUpdates?: (machineId: string, runtimeIds: readonly string[]) => unknown | Promise<unknown>
}

function ProtectionBadge({ status }: { status: "protected" | "upgrade_needed" | "unpinned" }) {
  const isProtected = status === "protected"
  const tooltip = isProtected
    ? community_machines_protection_tip_ok()
    : status === "unpinned"
      ? community_machines_protection_tip_unpinned()
      : community_machines_protection_tip_update()

  return (
    <Tooltip>
      <TooltipTrigger
        render={
          isProtected ? (
            <button
              type="button"
              aria-label={community_machines_protection_badge_ok_aria()}
              className={cn(
                "relative inline-flex size-5 shrink-0 items-center justify-center rounded-full",
                "bg-status-online/12 text-approval-pass transition-colors hover:bg-status-online/20",
                "dark:text-status-online focus-visible:ring-2 focus-visible:ring-ring focus-visible:outline-none",
                "max-sm:after:absolute max-sm:after:-inset-3 max-sm:after:content-['']",
              )}
            />
          ) : (
            <Badge
              variant="ghost"
              render={<button type="button" />}
              className={cn(
                "relative bg-warning/14 text-warning hover:bg-warning/22 hover:text-warning",
                "max-sm:after:absolute max-sm:after:-inset-y-3 max-sm:after:-inset-x-1 max-sm:after:content-['']",
              )}
            />
          )
        }
      >
        {isProtected ? (
          <Shield className="size-3" aria-hidden="true" />
        ) : (
          <>
            <ShieldAlert aria-hidden="true" />
            <span>{community_machines_protection_badge_not()}</span>
          </>
        )}
      </TooltipTrigger>
      <TooltipContent side="top" sideOffset={4}>
        {tooltip}
      </TooltipContent>
    </Tooltip>
  )
}

export function MachineCard(props: MachineCardProps) {
  const registry = useOptionalCommunityDbRegistry()
  const isPreview = useCommunityPreviewNavigation()
  if (!registry) return <MachineCardBody {...props} />
  return <MachineCardWithAccounts {...props} preview={isPreview} />
}

function MachineCardWithAccounts({
  preview,
  ...props
}: MachineCardProps & { preview: boolean }) {
  const accounts = useMachineAccounts(props.machine, { preview })
  return <MachineCardBody {...props} accounts={accounts} />
}

function MachineCardBody({
  machine,
  onDelete,
  onReconnect,
  reconnecting = false,
  onUpdate,
  updating = false,
  onStop,
  stopping = false,
  onRefresh,
  refreshing = false,
  suppressEmptyRuntimeNotice = false,
  verifiedOwnerRoot = null,
  isLocalMachine = false,
  canApproveRemoteBot,
  onBotApproved,
  startRemoteBotApproval,
  initialRemoteBotApproval,
  latestRuntimeVersions,
  onTriggerRuntimeUpdate,
  onTriggerMachineRuntimeUpdates,
  accounts,
}: MachineCardProps & { accounts?: UseMachineAccountsResult }) {
  const [copiedFixPrompt, setCopiedFixPrompt] = useState(false)
  const [copiedRebindCommand, setCopiedRebindCommand] = useTransientState<boolean>(2000, machine.id)
  const [updatingClis, setUpdatingClis] = useState(false)
  const [manageAccountsOpen, setManageAccountsOpen] = useState(false)
  const [selectedAccountRuntimeId, setSelectedAccountRuntimeId] = useState<string | undefined>(undefined)
  const [nowMs] = useState(() => Date.now())
  const isOnline = isPresenceOnline(machine.status)
  const ownerSecurity = machine.ownerSecurity
  const protectionState = useSyncExternalStore(
    subscribeAccountProtection,
    () => getAccountProtectionEnabled(),
    () => undefined,
  )
  const desktopRole = useSyncExternalStore(
    subscribeAccountProtection,
    () => getDesktopRole(),
    () => undefined,
  )
  const protectionEnabled = protectionState === true
  const isMainDesktop = canApproveRemoteBot ?? (isTauri() && isDesktop() && desktopRole === "main_computer")
  const hasPinnedRoot = Boolean(ownerSecurity?.pinnedRootKeyId)
  const rootMismatch = Boolean(
    hasPinnedRoot
    && verifiedOwnerRoot
    && ownerSecurity?.pinnedRootKeyId !== verifiedOwnerRoot.rootKeyId,
  )
  const rootPendingOrUnverified = Boolean(hasPinnedRoot && protectionState !== false && !verifiedOwnerRoot)
  const rebindCommand = rootMismatch && verifiedOwnerRoot
    ? buildOwnerRebindCommand(machine.id, verifiedOwnerRoot.rootPubKey)
    : null
  const hasValidMachineBotCert = Boolean(
    typeof ownerSecurity?.machineBotCertExpiresAt === "number"
    && ownerSecurity.machineBotCertExpiresAt > nowMs,
  )
  const displayName = machineName(machine)
  const isEligibleForRemoteBotApproval = Boolean(
    !rebindCommand
    && !rootMismatch
    && !rootPendingOrUnverified
    && !isLocalMachine
    && (
      initialRemoteBotApproval !== undefined
      || (protectionEnabled && isMainDesktop && hasPinnedRoot && !hasValidMachineBotCert)
    ),
  )
  const remoteBotApproval = useRemoteBotApproval({
    machineId: machine.id,
    machineLabel: displayName,
    active: isEligibleForRemoteBotApproval,
    onApproved: onBotApproved,
    startApproval: startRemoteBotApproval,
    initialState: initialRemoteBotApproval,
  })
  const showRemoteBotApproval = isEligibleForRemoteBotApproval
    && (isOnline || remoteBotApproval.state.phase !== "idle")
  const badgeStatus = rebindCommand || rootMismatch || rootPendingOrUnverified || !isOnline || !ownerSecurity
    ? null
    : ownerSecurity.ownerSig && ownerSecurity.ownerSigEnforced
      ? "protected"
      : protectionEnabled
        ? (ownerSecurity.ownerSig ? "unpinned" : "upgrade_needed")
        : null
  const supportedAccountRuntimeIds = useMemo(() => {
    const seenPools = new Set<string>()
    const ids: string[] = []
    for (const runtime of machine.availableRuntimes ?? []) {
      if (runtime.status === "unhealthy") continue
      const poolId = resolveMachineAccountPoolId(runtime.id)
      if (!poolId || seenPools.has(poolId)) continue
      seenPools.add(poolId)
      ids.push(runtime.id)
    }
    return ids
  }, [machine.availableRuntimes])
  const canManageAccounts =
    Boolean(accounts)
    && supportedAccountRuntimeIds.length > 0
    && hasMachineAccountsCapability(machine.capabilities)
  const openAccountsDialog = (runtimeId?: string) => {
    const poolId = runtimeId ? resolveMachineAccountPoolId(runtimeId) : null
    const matched = poolId
      ? supportedAccountRuntimeIds.find((id) => resolveMachineAccountPoolId(id) === poolId)
      : undefined
    setSelectedAccountRuntimeId(matched ?? supportedAccountRuntimeIds[0])
    setManageAccountsOpen(true)
    void accounts?.refresh(false, true)
  }
  const upgradableRuntimeIds = useMemo(
    () => getUpgradableRuntimeIds(machine, latestRuntimeVersions),
    [machine, latestRuntimeVersions],
  )
  const showUpdateClisButton = upgradableRuntimeIds.length > 0 && Boolean(onTriggerMachineRuntimeUpdates)
  const updateClisLabel = updatingClis
    ? errors_updating()
    : upgradableRuntimeIds.length === 1
      ? m.community_machines_update_agent_one()
      : m.community_machines_update_agent_many({ count: upgradableRuntimeIds.length })
  const handleUpdateClis = async () => {
    if (!onTriggerMachineRuntimeUpdates || upgradableRuntimeIds.length === 0 || updatingClis) return
    setUpdatingClis(true)
    try {
      await onTriggerMachineRuntimeUpdates(machine.id, upgradableRuntimeIds)
    } finally {
      setUpdatingClis(false)
    }
  }
  const lastSeenLabel = useMemo(
    () => machine.lastSeenAt === undefined
      ? m.community_machines_checking_last_seen()
      : machine.lastSeenAt
        ? m.community_machines_last_seen_ago({ time: timeAgo(machine.lastSeenAt) })
        : m.community_shell_rail_not_connected_yet(),
    [machine.lastSeenAt],
  )
  const platformLabel = formatMachinePlatform(machine.platform, machine.arch)
  const copyLastRuntimeErrorPrompt = async () => {
    const requested = machine.lastRuntimeError?.requested?.trim() || null
    const prompt = buildRuntimeFixPrompt({
      runtimeLabel: requested ? runtimeLabel(requested) : "your AI agent",
      runtimeId: requested,
      machineName: displayName,
      error: machine.lastRuntimeError
        ? `Needed ${requested ? runtimeLabel(requested) : "an AI agent"}, found: ${machine.lastRuntimeError.available.length > 0 ? machine.lastRuntimeError.available.map(runtimeLabel).join(", ") : "none"}`
        : null,
    })
    try {
      await copyTextToClipboard(prompt)
      setCopiedFixPrompt(true)
    } catch {
      toast.error(m.community_messages_copy_failed())
    }
  }
  const copyRebindCommand = async () => {
    if (!rebindCommand) return
    const trackCopy = (outcome: "ok" | "error", errorCode?: string) => trackAnalyticsEvent({
      kind: "interaction", name: "owner_security.machine_rebind_copy", surface: "machines",
      outcome, ...(errorCode ? { errorCode } : {}),
    })
    try {
      await copyTextToClipboard(rebindCommand)
      setCopiedRebindCommand(true)
      trackCopy("ok")
    } catch {
      trackCopy("error", "copy_failed")
      toast.error(m.community_messages_copy_failed())
    }
  }
  const hoverCapable = useHoverCapable()
  const actionsTriggerButton = (
    <Button
      variant="ghost"
      size="icon"
      aria-label={community_machines_actions_label()}
      data-testid={tid.machineActions(machine.id)}
      className="grid place-items-center rounded-md text-muted-foreground hover:bg-accent hover:text-foreground"
    >
      <MoreVertical className="size-4" />
    </Button>
  )
  return (
    <MachineCardFrame>
      <div
        className={
          showUpdateClisButton
            ? "grid grid-cols-[minmax(0,1fr)_auto] items-start gap-x-2.5 gap-y-3 sm:grid-cols-[minmax(0,1fr)_auto_auto]"
            : "grid grid-cols-[minmax(0,1fr)_auto] items-start gap-x-2.5 gap-y-3"
        }
      >
        <div className="order-1 flex min-w-0 items-start gap-3">
          <div className="grid size-10 shrink-0 place-items-center rounded-xl bg-secondary text-muted-foreground">
            <Monitor className="size-5" />
          </div>
          <div className="flex min-w-0 flex-1 flex-col gap-1">
            <div className="flex min-w-0 flex-wrap items-center gap-x-2 gap-y-1">
              <span className="truncate text-base font-medium leading-snug text-foreground">
                {machineName(machine)}
              </span>
              <PresenceStatus
                online={isOnline}
                known={machine.status !== undefined}
                label={
                  machine.status === undefined
                    ? community_settings_computer_use_checking()
                    : isOnline
                      ? common_status_online()
                      : community_shell_daemon_update_status_offline()
                }
              />
              {badgeStatus ? <ProtectionBadge status={badgeStatus} /> : null}
            </div>
            <span className="truncate text-xs text-muted-foreground">
              {`${platformLabel ?? ""}${machine.daemonVersion ? `${platformLabel ? " · " : ""}v${machine.daemonVersion}` : ""}${(platformLabel || machine.daemonVersion) ? " · " : ""}`}
              <Tooltip>
                <TooltipTrigger render={<span className="text-xs text-muted-foreground" />}>
                  {lastSeenLabel}
                </TooltipTrigger>
                <TooltipContent side="bottom" sideOffset={4}>
                  {machine.lastSeenAt ? new Date(machine.lastSeenAt).toLocaleString(getLocale()) : "—"}
                </TooltipContent>
              </Tooltip>
            </span>
            <MachineRuntimes
              runtimes={machine.availableRuntimes}
              machineId={machine.id}
              machineName={displayName}
              machineOnline={isOnline}
              machineCapabilities={machine.capabilities}
              latestVersions={latestRuntimeVersions}
              onTriggerRuntimeUpdate={onTriggerRuntimeUpdate}
              getRuntimePool={accounts?.getPool}
              getRuntimePoolActions={accounts?.getPoolActions}
              accountsBusy={accounts?.busy}
              accountsError={accounts?.error}
              accountsUnavailableNotice={accounts?.unavailableNotice}
              onOpenAccounts={accounts ? () => accounts.refresh(false, true) : undefined}
              onOpenMobileAccounts={canManageAccounts ? openAccountsDialog : undefined}
              onRefresh={onRefresh}
              refreshing={refreshing}
              suppressEmptyNotice={Boolean(machine.lastRuntimeError) || suppressEmptyRuntimeNotice}
            />
            {machine.lastRuntimeError && (
              <Alert
                variant="error"
                compact
                className="mt-2"
                title={community_machines_runtime_error_title()}
                action={(
                  <Button
                    type="button"
                    variant="outline"
                    size="sm"
                    className="shrink-0 gap-1.5 text-xs"
                    onClick={() => void copyLastRuntimeErrorPrompt()}
                  >
                    {copiedFixPrompt ? (
                      <Check className="size-3" aria-hidden />
                    ) : (
                      <Copy className="size-3" aria-hidden />
                    )}
                    <span>
                      {copiedFixPrompt ? common_state_copied() : community_machines_card_copy_fix_prompt()}
                    </span>
                  </Button>
                )}
              >
                {community_machines_runtime_error_detail({
                  requested: machine.lastRuntimeError.requested
                    ? runtimeLabel(machine.lastRuntimeError.requested)
                    : m.community_machines_runtime_error_any_agent(),
                  available: machine.lastRuntimeError.available.length > 0
                    ? machine.lastRuntimeError.available.map(runtimeLabel).join(", ")
                    : m.community_machines_runtime_error_none(),
                })}
              </Alert>
            )}
          </div>
        </div>
        {showUpdateClisButton && (
          <div className="order-3 col-span-2 flex justify-end sm:order-2 sm:col-span-1">
            <Button
              type="button"
              size="sm"
              loading={updatingClis}
              loadingText={updateClisLabel}
              data-testid={tid.machineRuntimeUpdateAllButton(machine.id)}
              className="w-full shrink-0 gap-1.5 sm:w-auto"
              onClick={() => void handleUpdateClis()}
            >
              <ArrowUp className="size-3.5" aria-hidden="true" />
              <span>{updateClisLabel}</span>
            </Button>
          </div>
        )}
        <div className="order-2 justify-self-end sm:order-3">
          <DropdownMenu>
            {hoverCapable ? (
              <Tooltip>
                <DropdownMenuTrigger render={<TooltipTrigger render={actionsTriggerButton} />} />
                <TooltipContent>{community_machines_actions_label()}</TooltipContent>
              </Tooltip>
            ) : (
              <DropdownMenuTrigger render={actionsTriggerButton} />
            )}
            <DropdownMenuContent align="end">
              {canManageAccounts && (
                <DropdownMenuItem
                  data-testid={tid.machineManageAccounts(machine.id)}
                  onClick={() => openAccountsDialog()}
                  disabled={refreshing || stopping || updating}
                >
                  {community_machines_accounts_dialog_title()}
                </DropdownMenuItem>
              )}
              {onRefresh && (isOnline || refreshing) && (
                <DropdownMenuItem
                  data-testid={tid.machineRefresh(machine.id)}
                  onClick={onRefresh}
                  disabled={refreshing || stopping || updating}
                >
                  {refreshing ? (
                    <span className="inline-flex items-center gap-1.5">
                      <Spinner size="sm" />
                      <span>{community_machines_state_restarting()}</span>
                    </span>
                  ) : <span>{community_machines_action_restart()}</span>}
                </DropdownMenuItem>
              )}
              {(onUpdate || updating) && (
                <DropdownMenuItem
                  data-testid={tid.machineUpdate(machine.id)}
                  onClick={updating ? undefined : onUpdate}
                  disabled={updating || refreshing || stopping}
                >
                  {updating ? (
                    <span className="inline-flex items-center gap-1.5">
                      <Spinner size="sm" />
                      <span>{errors_updating()}</span>
                    </span>
                  ) : <span>{community_machines_menu_install_update()}</span>}
                </DropdownMenuItem>
              )}
              {isOnline ? (
                onStop && (
                  <DropdownMenuItem
                    data-testid={tid.machineStop(machine.id)}
                    onClick={onStop}
                    disabled={stopping || refreshing || updating}
                  >
                    {stopping ? (
                      <span className="inline-flex items-center gap-1.5">
                        <Spinner size="sm" />
                        <span>{community_machines_state_disconnecting()}</span>
                      </span>
                    ) : <span>{community_machines_menu_disconnect()}</span>}
                  </DropdownMenuItem>
                )
              ) : (
                <DropdownMenuItem onClick={onReconnect} disabled={refreshing || reconnecting || updating}>
                  {reconnecting ? (
                    <span className="inline-flex items-center gap-1.5">
                      <Spinner size="sm" />
                      <span>{community_machines_state_reconnecting()}</span>
                    </span>
                  ) : <span>{community_machines_action_reconnect()}</span>}
                </DropdownMenuItem>
              )}
              <DropdownMenuItem onClick={onDelete} disabled={refreshing || updating} className="text-destructive">
                {community_bots_local_triggers_delete_action()}
              </DropdownMenuItem>
            </DropdownMenuContent>
          </DropdownMenu>
        </div>
      </div>
      {rebindCommand && (
        <Alert
          variant="warning"
          compact
          className="flex-col items-stretch sm:flex-row sm:items-center"
          icon={<ShieldAlert className="mt-0.5 size-3.5 shrink-0 text-warning" aria-hidden="true" />}
          title={community_machines_rebind_title()}
          action={(
            <Button
              type="button"
              variant="outline"
              size="sm"
              className="w-full shrink-0 gap-1.5 text-xs sm:w-auto"
              onClick={() => void copyRebindCommand()}
            >
              {copiedRebindCommand ? <Check className="size-3" aria-hidden /> : <Copy className="size-3" aria-hidden />}
              <span>
                {copiedRebindCommand ? common_state_copied() : community_machines_pair_copy_command_tooltip()}
              </span>
            </Button>
          )}
        >
          {community_machines_rebind_desc()}
        </Alert>
      )}
      {showRemoteBotApproval && (
        <RemoteBotApprovalAlert
          machineLabel={displayName}
          state={remoteBotApproval.state}
          remainingMs={remoteBotApproval.remainingMs}
          copiedCommand={remoteBotApproval.copiedCommand}
          onStart={() => { void remoteBotApproval.start() }}
          onCancel={remoteBotApproval.cancel}
          onCopy={(command) => { void remoteBotApproval.copyCommand(command) }}
        />
      )}
      {!isOnline && !refreshing && !updating && (
        <div className="flex justify-end">
          <Button
            variant="secondary"
            size="sm"
            loading={reconnecting}
            loadingText={community_machines_state_reconnecting()}
            data-onboarding-target="reconnect-machine"
            data-onboarding-id={machine.id}
            data-reconnecting={reconnecting ? "true" : undefined}
            onClick={onReconnect}
          >
            <span>{community_machines_action_reconnect()}</span>
          </Button>
        </div>
      )}
      {canManageAccounts && accounts && (
        <MachineAccountsDialog
          loadControl={overlayLoad(() => setManageAccountsOpen(false), manageAccountsOpen)}
          open={manageAccountsOpen}
          onOpenChange={setManageAccountsOpen}
          machineId={machine.id}
          machineName={displayName}
          machineOnline={isOnline}
          supportedRuntimeIds={supportedAccountRuntimeIds}
          selectedRuntimeId={selectedAccountRuntimeId}
          onSelectRuntimeId={setSelectedAccountRuntimeId}
          getPool={accounts.getPool}
          getPoolActions={accounts.getPoolActions}
          busy={accounts.busy}
          error={accounts.error}
          unavailableNotice={accounts.unavailableNotice}
          getPoolUnavailableNotice={accounts.getPoolUnavailableNotice}
          onRefresh={() => accounts.refresh(true)}
        />
      )}
    </MachineCardFrame>
  )
}
