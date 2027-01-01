"use client"
import * as msg from "#paraglide/messages"
import { auth_mobile_button_label } from "#paraglide/messages/auth_mobile_button_label"
import { auth_mobile_dialog_title } from "#paraglide/messages/auth_mobile_dialog_title"
import { common_action_cancel } from "#paraglide/messages/common_action_cancel"
import { community_bots_create_title } from "#paraglide/messages/community_bots_create_title"
import { agents_hub_cta_download } from "#paraglide/messages/agents_hub_cta_download"
import { community_machines_disconnect_action } from "#paraglide/messages/community_machines_disconnect_action"
import {
  community_machines_disconnect_dialog_desc,
} from "#paraglide/messages/community_machines_disconnect_dialog_desc"
import { community_machines_disconnect_title } from "#paraglide/messages/community_machines_disconnect_title"
import { community_machines_load_error_title } from "#paraglide/messages/community_machines_load_error_title"
import {
  community_machines_mobile_computer_nearby,
} from "#paraglide/messages/community_machines_mobile_computer_nearby"
import { community_machines_needs_agent_copy } from "#paraglide/messages/community_machines_needs_agent_copy"
import { community_machines_ready_for_bots_suffix } from "#paraglide/messages/community_machines_ready_for_bots_suffix"
import { community_machines_update_dialog_desc } from "#paraglide/messages/community_machines_update_dialog_desc"
import {
  community_onboarding_machine_gallery_title,
} from "#paraglide/messages/community_onboarding_machine_gallery_title"
import {
  community_shell_daemon_update_status_ready,
} from "#paraglide/messages/community_shell_daemon_update_status_ready"
import { home_demo_connect_machine_short } from "#paraglide/messages/home_demo_connect_machine_short"
import { home_preview_machines_heading } from "#paraglide/messages/home_preview_machines_heading"
import { ConversationResolutionErrorFrame } from "../channels/conversation-resolution-error-frame"
import { useAtom, useCreateAtom } from "@tanstack/react-store"
import { getCommunityRuntime } from "@/stores/community/runtime"
import { useCallback, useEffect, useRef } from "react"
import { useCommunityModuleLocation } from "@/contexts/community/module-route"
import { commitCommunityApplicationHistory } from "@/lib/community/navigation/application-location"
import { toast } from "sonner"
import { webSdk } from "@/lib/alook-sdk"
import { withOwnerSign } from "@/lib/owner-auth/egress-stub"
import { useVerifiedOwnerRoot } from "@/hooks/community/use-owner-security-inventory"
import { HomeMobileHeader } from "../home-mobile-header"
import { useQueryClient, useQuery, useMutation } from "@tanstack/react-query"
import { useCommunityMutationOrigin } from "@/hooks/community/community-origin"
import { useCommunityViewSource } from "@/hooks/community/use-community-view-source"
import type { AlookMode } from "@alook/shared"
import { isDesktop, isMobile, isTauri } from "@alook/shared/mode"
import type { MachineSummary } from "@/hooks/community/use-machines"
import { useDesktopLocalReconnect, useLocalDaemonState } from "@/hooks/community/use-desktop-local-daemon"
import {
  cleanupDeletedLocalMachine,
  findOwnedLocalMachine,
  isDesktopLocalDaemonSupported,
} from "@/lib/community/desktop-local-daemon"
import { DesktopPlatformIcon } from "@/components/home/hero-download-cta"
import { useDownloadEnvironment } from "@/hooks/use-download-environment"
import { useIsMobile } from "@/hooks/use-mobile"
import { useTransientState } from "@/hooks/use-transient-state"
import { ArrowRight, ArrowUpRight, Check, Copy, HelpCircle, Share, Smartphone } from "@/components/icons/lucide"
import {
  canNativeShareDesktopLink,
  isMobileMachinePairingContext,
  shareOrCopyDesktopDownloadLink,
  trackMobilePairingAction,
} from "@/lib/community/machines/mobile-pairing"
import { isPresenceOnline, isSelfHostedPlan } from "@alook/shared"
import { Button } from "@/components/ui/button"
import { IconButton } from "@/components/ui/icon-button"
import { Tooltip, TooltipContent, TooltipTrigger } from "@/components/ui/tooltip"
import { createPreloadableLazy } from "@/lib/preloadable-lazy"
import { overlayLoad } from "@/lib/overlay-load"
import { handleMessageExternalLinkClick } from "@/components/community/messages/markdown/message-external-link"
import { ScrollArea } from "@/components/ui/scroll-area"
import { ConfirmDialog } from "@/components/ui/confirm-dialog"
import { getErrorMessage, isOwnerSignCancelled, type FeatureErrorMap } from "@/lib/api/client"
import { cn, getAppMode } from "@/lib/utils"
import { machineName } from "@/lib/community/bots/machine-name"
import { MachineCard } from "./machine-card"
import { MachineDeleteDialog } from "./machine-delete-dialog"
import { MACHINE_LIST_HEADING_CLASSES, MachineListSkeleton } from "./machine-list-skeleton"
import { MachineRefreshDialog } from "./machine-refresh-dialog"
import { PairMachineSheet, type PairMachineSheetMode } from "./pair-machine-sheet"
import {
  captureMachinesPublication,
  hasHealthyRuntime,
  needsAgentOnOnlineMachines,
  publishMachines,
  replaceMachines,
} from "@/lib/community/bots/machines"
import { useMachines, machinesQueryFn } from "@/hooks/community/use-machines"
import {
  trackEmptyStateCtaClick,
  useTrackEmptyStateShown,
} from "@/hooks/community/use-empty-state-telemetry"
import type { DesktopAgentInstallGuide } from "@/lib/community/desktop-onboarding-agents"
import { AgentInstallShortcutIcons } from "./agent-install-shortcuts"
import { useBots } from "@/hooks/community/use-bots"
import { useBilling } from "@/hooks/community/use-billing"
import { canUpgradePlan } from "@/lib/billing/plan-upgrade"
import { CapacityUpgradeStrip } from "../billing/plan-upgrade-prompts"
import { useAcceptedMachinePairing } from "@/stores/community"
import { communityKeys } from "@/lib/query-keys"
import { getCommunityDbRegistry } from "@/lib/community-db/collections"
import { markDesktopOnboardingCompleted } from "@/lib/community/desktop-onboarding"
import { dismissWebDesktopDownloadPrompt } from "@/lib/community/web-desktop-download-prompt"
import { trackDesktopDownloadClicked } from "@/lib/analytics"
import { trackAnalyticsEvent } from "@/lib/analytics-foundation"
import { tid } from "@/lib/community/testids"
import { removeCommunityParam } from "@/lib/community/navigation/community-route"
import { MachineCapacityUsage, MachineLimitDialog } from "./machine-capacity"
import { HOME_TAB_COLUMN_CLASS } from "../home-tab-layout"
import { useSkeletonRevealMotion } from "@/hooks/use-surface-continuity-motion"
import { useHydratedClient } from "@/hooks/use-hydrated-client"
import { useCommunityPreviewNavigation } from "../shell/community-preview-navigation"
import { requestMachineUpdate } from "../shell/user-bar/use-shell-daemon-update-controller"
import {
  hasOnlineMachineWithRuntimes,
  latestRuntimeVersionsOptions,
  useTriggerRuntimeUpdate,
} from "@/lib/community/bots/runtime-updates"
import {
  beginMachineUpdates,
  clearMachineUpdates,
  formatMachineUpdateRequestError,
  getMachineUpdateSnapshot,
  isMachineUpdateActive,
  isOnlineUpdatableMachine,
  latestDaemonVersionQueryOptions,
  settleMachineUpdates,
  useMachineUpdateSync,
} from "@/lib/community/ws/machine-update-status-events"

const EMPTY_RUNTIME_VERSIONS: Readonly<Record<string, string | null>> = Object.freeze({})

const MachineHelpGallery = createPreloadableLazy(
  () => import("@/components/community/onboarding-tiles/machine-help-gallery").then((mod) => mod.MachineHelpGallery),
).Component
Object.assign(MachineHelpGallery, { displayName: "MachineHelpGallery" })

const mobileSignInDialogLazy = createPreloadableLazy(
  () => import("./mobile-sign-in-dialog").then((mod) => mod.MobileSignInDialog),
)
const MobileSignInDialog = mobileSignInDialogLazy.Component
Object.assign(MobileSignInDialog, { displayName: "MobileSignInDialog" })

const agentInstallDialogLazy = createPreloadableLazy(
  () => import("../shell/desktop-onboarding-dialog").then((mod) => mod.AgentInstallDialog),
)
const AgentInstallDialog = agentInstallDialogLazy.Component
Object.assign(AgentInstallDialog, { displayName: "AgentInstallDialog" })

const MachineConnectTile = createPreloadableLazy(
  () => import("@/components/community/onboarding-tiles/machine-connect-tile").then((m) => m.MachineConnectTile),
  undefined,
  { silent: true },
).Component

export { MachineListSkeleton }

function latchOnboardingForAccount(accountId: string | null | undefined): void {
  if (!accountId) return
  markDesktopOnboardingCompleted(accountId)
  dismissWebDesktopDownloadPrompt(accountId)
}

export function canUpdateMachine(
  machine: Pick<MachineSummary, "status" | "daemonVersion">,
  latestVersion: string | null,
  controllerMode: AlookMode,
): boolean {
  return controllerMode !== "dev" && isOnlineUpdatableMachine(machine, latestVersion)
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
        machineName: machine ? machineName(machine) : msg.community_machines_this_computer(),
      })}
      description={community_machines_update_dialog_desc()}
      confirmLabel={msg.community_machines_list_install_update()}
      confirmTestId={tid.machineUpdateConfirm}
      onConfirm={() => { if (machine) onConfirm(machine) }}
    />
  )
}

export function MachineList({ onBack }: { onBack?: () => void } = {}) {
  const { router, searchParams, routeCommitted } = useCommunityModuleLocation()
  const queryClient = useQueryClient()
  const origin = useCommunityMutationOrigin()
  const source = useCommunityViewSource("machine-list")
  const localDaemonState = useLocalDaemonState()
  const accountId = getCommunityDbRegistry(queryClient)?.accountId
  const { reconnectIfLocal } = useDesktopLocalReconnect({ accountId, origin, source })
  const { machines, capacityPending, data: machinesData, isPending: queryLoading, isError: queryError, error: machinesError, isFetching: retryingMachines, refetch: retryMachines } = useMachines()
  const machinesLoading = queryLoading || machinesData?.complete === false && machines.length === 0
  const capacity = machinesData?.machineCapacity ?? null
  const isSelfHosted = isSelfHostedPlan(capacity?.plan)
  const [limitOpen, setLimitOpen] = useAtom(useCreateAtom(false))
  const billing = useBilling(null, !isSelfHosted && limitOpen)
  const viewPlan = useCallback(() => {
    const next = new URL(routeCommitted ? window.location.href : `/c/me/machines?${searchParams.toString()}`, window.location.origin)
    next.searchParams.delete("billing")
    next.searchParams.set("settings", "billing")
    const href = `${next.pathname}${next.search}${next.hash}`
    if (routeCommitted) commitCommunityApplicationHistory("push", href)
    else router.push(href)
  }, [routeCommitted, router, searchParams])
  const {
    bots,
    data: botsData,
    isPending: botsLoading,
    isError: botsError,
  } = useBots()
  const acceptedPairing = useAcceptedMachinePairing()
  const [pairOpen, setPairOpen] = useAtom(useCreateAtom(false))
  const [helpOpen, setHelpOpen] = useAtom(useCreateAtom(false))
  const [mobileSignInOpen, setMobileSignInOpen] = useAtom(useCreateAtom(false))
  const [installAgentOpen, setInstallAgentOpen] = useAtom(useCreateAtom(false))
  const [installAgentId, setInstallAgentId] = useAtom(
    useCreateAtom<DesktopAgentInstallGuide["id"] | null>(null),
  )
  const [pairMode, setPairMode] = useAtom(useCreateAtom<PairMachineSheetMode>({ kind: "pair" }))
  const [pendingTokenId, setPendingTokenId] = useAtom(useCreateAtom<string | null>(null))
  const [activePairMachineId, setActivePairMachineId] = useAtom(useCreateAtom<string | null>(null))
  const [connectedHostname, setConnectedHostname] = useAtom(useCreateAtom<string | null>(null))
  const [deleteMachineId, setDeleteMachineId] = useAtom(useCreateAtom<string | null>(null))
  const [updateMachineId, setUpdateMachineId] = useAtom(useCreateAtom<string | null>(null))
  const [refreshMachineId, setRefreshMachineId] = useAtom(useCreateAtom<string | null>(null))
  const [stopMachineId, setStopMachineId] = useAtom(useCreateAtom<string | null>(null))
  const pendingCommandsAtom = useCreateAtom(new Map<string, "stop" | "refresh">())
  const [pendingCommands, setPendingCommands] = useAtom(pendingCommandsAtom)
  const confirmRefresh = machines.find((machine) => machine.id === refreshMachineId) ?? null
  const confirmStop = machines.find((machine) => machine.id === stopMachineId) ?? null
  const confirmDelete = machines.find((machine) => machine.id === deleteMachineId) ?? null
  const confirmUpdate = machines.find((machine) => machine.id === updateMachineId) ?? null
  const setConfirmDelete = (machine: MachineSummary | null) => setDeleteMachineId(machine?.id ?? null)
  const setConfirmUpdate = (machine: MachineSummary | null) => setUpdateMachineId(machine?.id ?? null)
  const hydratedClient = useHydratedClient()
  const isMobileViewport = useIsMobile()
  const downloadEnvironment = useDownloadEnvironment()
  const [shareFeedback, setShareFeedback] = useTransientState<"shared" | "copied">(2500)
  const isPreview = useCommunityPreviewNavigation()
  const controllerMode = getAppMode()
  const versionQuery = useQuery(latestDaemonVersionQueryOptions(controllerMode !== "dev", origin.run))
  const latestVersion = versionQuery.data?.version ?? null
  const latestRuntimeVersionsEnabled = !isPreview && hydratedClient && hasOnlineMachineWithRuntimes(machines)
  const latestRuntimeVersionsQuery = useQuery({
    ...latestRuntimeVersionsOptions(),
    enabled: latestRuntimeVersionsEnabled,
  })
  const latestRuntimeVersions = latestRuntimeVersionsEnabled
    ? (latestRuntimeVersionsQuery.data?.versions ?? EMPTY_RUNTIME_VERSIONS)
    : EMPTY_RUNTIME_VERSIONS
  const verifiedOwnerRoot = useVerifiedOwnerRoot(
    accountId,
    !isPreview && hydratedClient && source.online && machines.some((m) => Boolean(m.ownerSecurity?.pinnedRootKeyId)),
  )
  const {
    triggerUpdate: triggerRuntimeUpdate,
    triggerMachineUpdates: triggerMachineRuntimeUpdates,
  } = useTriggerRuntimeUpdate()
  const machineCommand = useMutation({ mutationKey: ["community", "machine-command"], scope: { id: "community-machine-command" },
    mutationFn: async ({ kind, id, token, assert }: { kind: "delete" | "stop" | "refresh"; id: string; token: ReturnType<typeof origin.begin>["token"]; assert: ReturnType<typeof source.capture> }) => {
      origin.assert(token)
      const key = communityKeys.machines()
      const original = captureMachinesPublication(queryClient)
      await origin.runWith(
        token,
        (options) => (
          kind === "delete"
            ? webSdk.machines.delete(
              id,
              withOwnerSign(options, {
                kind: "control", scope: "machine:delete", machineId: id,
                payload: { type: "machine:delete", machineId: id },
              }),
            )
            : kind === "stop"
              ? webSdk.machines.stop(id, options)
              : webSdk.machines.refresh(id, options)
        ),
        { assertActive: assert },
      )
      origin.assert(token)
      if (kind === "delete") {
        latchOnboardingForAccount(accountId)
        if (!await publishMachines(queryClient, original, (current) => current ? replaceMachines(current, current.machines.filter((row) => row.id !== id)) : current)) return
      }
      if (queryClient.getQueryCache().get(original.query.queryHash) !== original.query) return
      await queryClient.invalidateQueries({ queryKey: key, exact: true })
      origin.assert(token)
    },
  })

  useEffect(() => {
    if (!pairOpen || !pendingTokenId || acceptedPairing?.tokenId !== pendingTokenId) return
    if (activePairMachineId && acceptedPairing.machineId !== activePairMachineId) return
    const justConnected = machines.find((machine) => machine.id === acceptedPairing.machineId
      && machine.lastSeenAt && isPresenceOnline(machine.status))
    if (justConnected && !connectedHostname) {
      latchOnboardingForAccount(getCommunityDbRegistry(queryClient)?.accountId)
      setConnectedHostname(justConnected.hostname || msg.community_bots_machine_label())
    }
  }, [
    machines, acceptedPairing, pendingTokenId, pairOpen,
    activePairMachineId, connectedHostname, queryClient, setConnectedHostname,
  ])

  const resetPairing = useCallback(() => {
    setPendingTokenId(null)
    setActivePairMachineId(null)
    setConnectedHostname(null)
    getCommunityRuntime(queryClient).ui.actions.setAcceptedMachinePairing(null)
  }, [queryClient, setActivePairMachineId, setConnectedHostname, setPendingTokenId])

  const openPair = useCallback(() => {
    setPairMode({ kind: "pair" })
    if (!isSelfHosted) {
      if (!capacity) {
        void queryClient.invalidateQueries({ queryKey: communityKeys.machines() })
        toast.error(getErrorMessage(machinesError, msg.community_machines_list_allowance_load_error()))
        return
      }
      if (capacity.ownedCount >= capacity.limit) {
        setLimitOpen(true)
        return
      }
    }
    resetPairing()
    setPairOpen(true)
  }, [capacity, isSelfHosted, machinesError, queryClient, resetPairing, setLimitOpen, setPairMode, setPairOpen])

  const closePair = useCallback((open: boolean) => {
    setPairOpen(open)
    if (!open) resetPairing()
  }, [resetPairing, setPairOpen])

  const onLimitReached = useCallback(async () => {
    const assert = source.capture()
    assert()
    closePair(false)
    try {
      await queryClient.query({ queryKey: communityKeys.machines(), queryFn: machinesQueryFn, staleTime: 0, select: undefined })
      assert()
      setLimitOpen(true)
    } catch (error) {
      try { assert() } catch { return }
      toast.error(getErrorMessage(error, msg.community_machines_list_allowance_refresh_error()))
    }
  }, [closePair, queryClient, setLimitOpen, source])

  const openReconnectSheet = useCallback((machine: MachineSummary) => {
    setPairMode({
      kind: "reconnect",
      machineId: machine.id,
      hostname: machine.hostname || msg.community_bots_machine_label(),
    })
    resetPairing()
    setActivePairMachineId(machine.id)
    setPairOpen(true)
  }, [resetPairing, setActivePairMachineId, setPairMode, setPairOpen])

  const openReconnect = useCallback((machine: MachineSummary) => {
    if (!(isTauri() && isDesktop())) {
      openReconnectSheet(machine)
      return
    }
    void reconnectIfLocal(machine.id).then((outcome) => {
      if (outcome.status === "started" || outcome.status === "already_in_progress") return
      if (outcome.status === "limit_reached") {
        setPairMode({
          kind: "reconnect",
          machineId: machine.id,
          hostname: machine.hostname || msg.community_bots_machine_label(),
        })
        void onLimitReached()
        return
      }
      openReconnectSheet(machine)
    })
  }, [onLimitReached, openReconnectSheet, reconnectIfLocal, setPairMode])

  // Deep-link from BotList's "Bring online" button (`?reconnect=<machineId>`)
  // — auto-open the same reconnect Sheet MachineCard's "Reconnect…" opens.
  // Cleared via replace() once handled so a refresh/back-nav doesn't reopen
  // it; a one-shot ref keyed by the param value stops it re-firing while
  // `machines` refetches in the background before the replace lands.
  const handledReconnectRef = useRef<string | null>(null)
  useEffect(() => {
    const reconnectId = searchParams.get("reconnect")
    if (!routeCommitted || !reconnectId || handledReconnectRef.current === reconnectId || machinesLoading) return
    handledReconnectRef.current = reconnectId
    const machine = machines.find((m) => m.id === reconnectId)
    if (machine) {
      if (searchParams.get("manual") === "1") openReconnectSheet(machine)
      else openReconnect(machine)
    }
    const search = searchParams.toString()
    const href = `/c/me/machines${search ? `?${search}` : ""}`
    router.replace(removeCommunityParam(removeCommunityParam(href, "reconnect"), "manual"))
  }, [routeCommitted, searchParams, machines, machinesLoading, openReconnect, openReconnectSheet, router])

  const onConfirmDelete = async () => {
    if (!confirmDelete) return
    const id = confirmDelete.id, assert = source.capture(), token = origin.begin().token
    assert()
    setConfirmDelete(null)
    const accountId = getCommunityDbRegistry(queryClient)?.accountId
    const localOwned = isDesktopLocalDaemonSupported()
      ? await findOwnedLocalMachine(id, accountId)
      : null
    try {
      await machineCommand.mutateAsync({ kind: "delete", id, token, assert })
      if (localOwned) {
        void cleanupDeletedLocalMachine(id)
      }
    } catch (error) {
      try { assert() } catch { return }
      if ((error instanceof DOMException && error.name === "AbortError") || isOwnerSignCancelled(error)) return
      const deleteErrorMap: FeatureErrorMap = {
        machine_has_bots: () => msg.community_machines_list_delete_has_bots(),
      }
      toast.error(getErrorMessage(error, msg.community_machines_list_delete_error(), deleteErrorMap))
    }
  }

  const handleSetPendingTokenId = useCallback((tokenId: string | null, expectedMachineId?: string | null) => {
    setPendingTokenId(tokenId)
    if (expectedMachineId !== undefined) setActivePairMachineId(expectedMachineId)
  }, [setActivePairMachineId, setPendingTokenId])

  const onMachineUpdateFailure = useCallback((_machineId: string, reason: string, wasActive: boolean) => {
    if (wasActive) toast.error(reason)
  }, [])
  const machinesQualified = !queryLoading
    && !queryError
    && machinesData !== undefined
    && machinesData.complete !== false
    && machinesData.observed !== false
  const updateEntries = useMachineUpdateSync(queryClient, machines, latestVersion, {
    enabled: machinesQualified,
    onFailure: onMachineUpdateFailure,
  })

  const onConfirmUpdate = async (machine: MachineSummary) => {
    if (pendingCommandsAtom.get().has(machine.id) || isMachineUpdateActive(getMachineUpdateSnapshot(queryClient).get(machine.id))) {
      setConfirmUpdate(null)
      return
    }
    let assert: ReturnType<typeof source.capture>
    let token: ReturnType<typeof origin.begin>["token"]
    let authentication: ReturnType<NonNullable<typeof origin.registry>["authenticationView"]["get"]>
    try {
      assert = source.capture()
      assert.assertOwner()
      token = origin.begin().token
      authentication = origin.registry!.authenticationView.get()
      origin.assertOwner(token)
    } catch {
      return
    }
    setConfirmUpdate(null)
    const requestId = beginMachineUpdates(queryClient, [{ id: machine.id, daemonVersion: machine.daemonVersion }])
    const isOwnerCurrent = (): boolean => {
      try { origin.assertOwner(token) } catch { return false }
      const current = origin.registry!.authenticationView.get()
      return current.active && current.generation === authentication.generation
    }
    try {
      await requestMachineUpdate(machine.id)
      if (!isOwnerCurrent()) {
        clearMachineUpdates(queryClient, { machineId: machine.id, requestId })
        return
      }
      settleMachineUpdates(queryClient, requestId, [machine.id], [])
      void queryClient.invalidateQueries({ queryKey: communityKeys.machines(), exact: true })
      try { assert.assertOwner() } catch { return }
      if (getMachineUpdateSnapshot(queryClient).get(machine.id)?.phase === "accepted") {
        toast.success(msg.community_machines_list_update_requested())
      }
    } catch (error) {
      if (!isOwnerCurrent() || isOwnerSignCancelled(error)) {
        clearMachineUpdates(queryClient, { machineId: machine.id, requestId })
        return
      }
      const reason = formatMachineUpdateRequestError(error, msg.community_machines_list_update_start_error())
      settleMachineUpdates(queryClient, requestId, [], [machine.id], { [machine.id]: reason })
      try { assert.assertOwner() } catch { return }
      toast.error(reason)
    }
  }

  const dispatchMachineCommand = async (machine: MachineSummary, kind: "stop" | "refresh") => {
    if (!isPresenceOnline(machine.status) || pendingCommandsAtom.get().has(machine.id) || isMachineUpdateActive(getMachineUpdateSnapshot(queryClient).get(machine.id))) return
    const assert = source.capture(), token = origin.begin().token
    assert()
    setPendingCommands((current) => new Map(current).set(machine.id, kind))
    try {
      await machineCommand.mutateAsync({ kind, id: machine.id, token, assert })
      assert()
      toast.success(
        kind === "stop"
          ? msg.community_machines_list_disconnect_requested()
          : msg.community_machines_list_restart_requested(),
      )
    } catch (error) {
      try { assert() } catch { return }
      if (!(error instanceof DOMException && error.name === "AbortError")) {
        const controlErrorMap: FeatureErrorMap = {
          daemon_upgrade_required: () => msg.community_machines_err_daemon_upgrade(),
          machine_offline: () => msg.community_machines_err_offline(),
        }
        toast.error(getErrorMessage(
          error,
          kind === "stop"
            ? msg.community_machines_list_disconnect_error()
            : msg.community_machines_list_restart_error(),
          controlErrorMap,
        ))
      }
    } finally {
      setPendingCommands((current) => { const next = new Map(current); next.delete(machine.id); return next })
    }
  }

  const botsToDelete = confirmDelete
    ? bots.filter((b) => b.machineId === confirmDelete.id)
    : []

  const backBar = <HomeMobileHeader title={home_preview_machines_heading()} onBack={onBack} />
  const limitDialog = isSelfHosted ? null : <MachineLimitDialog open={limitOpen} onOpenChange={setLimitOpen} onViewPlan={viewPlan} summary={capacity} offers={billing.data?.offers} reconnect={pairMode.kind === "reconnect"} />
  const usage = isSelfHosted ? null : <MachineCapacityUsage summary={capacity} onViewPlan={viewPlan} />
  const isAtCapacity = !isSelfHosted && Boolean(capacity && capacity.limit > 0 && capacity.ownedCount >= capacity.limit)
  const canUpgradeMachines = !isSelfHosted && canUpgradePlan("machine", capacity, billing.data?.offers)

  const contentRef = useRef<HTMLDivElement>(null)
  useSkeletonRevealMotion({ ref: contentRef, loading: machinesLoading })

  const isDesktopApp = hydratedClient && isTauri() && isDesktop()
  const showMobileSignIn = hydratedClient && !isMobile()
  const isMobilePairing = isMobileMachinePairingContext({
    hydrated: hydratedClient,
    isMobileViewport,
    downloadPlatform: downloadEnvironment.platform,
  })
  const canShareDesktopLink = hydratedClient && canNativeShareDesktopLink()
  const isEmpty = machines.length === 0
  const botsConfirmedEmpty =
    !botsLoading
    && !botsError
    && botsData !== undefined
    && botsData.observed !== false
    && bots.length === 0
  const hasHealthyOnlineMachine =
    machinesQualified
    && machines.some((m) => isPresenceOnline(m.status) && hasHealthyRuntime(m))
  const showNeedsAgentStrip =
    machinesQualified
    && botsConfirmedEmpty
    && needsAgentOnOnlineMachines(machines)
  const showReadyForBotsStrip = hasHealthyOnlineMachine && botsConfirmedEmpty
  const machinesEmptyVariant = isEmpty
    ? (isMobilePairing ? "empty_mobile" : "empty_desktop")
    : showNeedsAgentStrip
      ? "needs_agent"
      : showReadyForBotsStrip
        ? "ready_for_bots"
        : null
  useTrackEmptyStateShown(
    "machines",
    machinesEmptyVariant,
    !isPreview && !machinesLoading && !(queryError && machinesData === undefined),
  )

  if (machinesLoading) {
    return <MachineListSkeleton onBack={onBack} />
  }

  if (queryError && machinesData === undefined) {
    return (
      <div className="flex min-h-0 flex-1 flex-col">
        {backBar}
        <ConversationResolutionErrorFrame
          as="div"
          title={community_machines_load_error_title()}
          source="machines"
          error={machinesError}
          retrying={retryingMachines}
          onRetry={() => { void retryMachines() }}
        />
      </div>
    )
  }

  const openInstallAgent = (agentId: DesktopAgentInstallGuide["id"]) => {
    setInstallAgentId(agentId)
    setInstallAgentOpen(true)
  }

  const refreshMachinesForInstall = async () => {
    const res = await retryMachines()
    return res?.data?.machines ?? machines
  }

  const handleShareDesktopLink = async () => {
    trackEmptyStateCtaClick("machines", "empty_mobile", "share_desktop_link", {
      preview: isPreview,
    })
    const outcome = await shareOrCopyDesktopDownloadLink()
    if (outcome === "shared") {
      trackMobilePairingAction("machines_empty", "desktop_link_share")
      setShareFeedback("shared")
      toast.success(msg.community_machines_desktop_link_shared())
    } else if (outcome === "copied") {
      trackMobilePairingAction("machines_empty", "desktop_link_copy")
      setShareFeedback("copied")
      toast.success(msg.community_machines_desktop_link_copied())
    } else if (outcome === "failed") {
      toast.error(msg.community_messages_markdown_copy_link_error())
    }
  }

  return (
    <div ref={contentRef} className="flex min-h-0 flex-1 flex-col alook-rounded-inherit">
      {backBar}
      <ScrollArea
        className="min-h-0 flex-1"
        viewportClassName="scroll-fade-y scroll-fade-4"
        contentClassName={isEmpty ? "flex min-h-full flex-col gap-6 px-4 py-4 sm:p-6" : "flex flex-col gap-6 p-6"}
      >
        <div data-slot="home-tab-column" className={cn(HOME_TAB_COLUMN_CLASS, "flex flex-col gap-6", isEmpty && "flex-1")}>
          <header data-slot="community-machines-heading" className={MACHINE_LIST_HEADING_CLASSES.header}>
            <h1
              className={cn(
                MACHINE_LIST_HEADING_CLASSES.h1,
                onBack && "sr-only @[540px]:not-sr-only",
              )}
            >
              {home_preview_machines_heading()}
            </h1>
            <div data-slot="community-machines-heading-copy" className={MACHINE_LIST_HEADING_CLASSES.copy}>
              {usage}
            </div>
            <div data-slot="community-machines-heading-action" className={MACHINE_LIST_HEADING_CLASSES.action}>
              <IconButton
                variant="ghost"
                size="icon"
                tooltip={community_onboarding_machine_gallery_title()}
                aria-label={community_onboarding_machine_gallery_title()}
                onClick={() => setHelpOpen(true)}
                className="text-muted-foreground hover:text-foreground"
              >
                <HelpCircle className="size-5" />
              </IconButton>
              {showMobileSignIn ? (
                <Tooltip>
                  <TooltipTrigger render={
                    <Button
                      type="button"
                      variant="outline"
                      className="size-8 shrink-0 px-0 whitespace-nowrap alook-icon-touch @[540px]:w-auto @[540px]:px-2.5"
                      aria-label={auth_mobile_dialog_title()} data-testid={tid.machineMobileSignInOpen}
                      onPointerEnter={() => mobileSignInDialogLazy.preload()}
                      onFocus={() => mobileSignInDialogLazy.preload()}
                      onClick={() => setMobileSignInOpen(true)}
                    />
                  }>
                    <Smartphone className="size-4" aria-hidden="true" />
                    <span className="hidden @[540px]:inline">{auth_mobile_button_label()}</span>
                  </TooltipTrigger>
                  <TooltipContent>{auth_mobile_dialog_title()}</TooltipContent>
                </Tooltip>
              ) : null}
              {!isEmpty ? (
                <div data-onboarding-target="connect-machine" className="w-fit">
                  <Button
                    data-testid={tid.machinePairOpen}
                    onClick={openPair}
                    disabled={capacityPending}
                    title={
                      isAtCapacity
                        ? canUpgradeMachines
                          ? msg.community_machines_list_limit_upgrade_title()
                          : msg.community_machines_list_limit_remove_title()
                        : undefined
                    }
                  >
                    {home_demo_connect_machine_short()}
                  </Button>
                </div>
              ) : null}
            </div>
          </header>

          {!isEmpty && !isSelfHosted ? <CapacityUpgradeStrip kind="machine" summary={capacity} offers={billing.data?.offers} onUpgrade={viewPlan} testId={tid.machinesCapacityBanner} /> : null}

          {showNeedsAgentStrip ? (
            <div
              data-slot="machines-needs-agent-strip"
              data-testid={tid.machinesNeedsAgentStrip}
              className={cn(
                "flex flex-wrap items-center justify-between gap-3 rounded-xl",
                "border border-border/80 bg-card/80 px-4 py-3",
              )}
            >
              <p className="min-w-0 text-sm text-foreground">
                {community_machines_needs_agent_copy()}
              </p>
              <AgentInstallShortcutIcons
                onSelect={openInstallAgent}
                onPreload={() => { void agentInstallDialogLazy.preload() }}
                preview={isPreview}
              />
            </div>
          ) : null}

          {showReadyForBotsStrip ? (
            <div
              data-slot="machines-ready-for-bots-strip"
              data-testid={tid.machinesReadyForBotsStrip}
              className="flex flex-col gap-2 rounded-xl border border-border/80 bg-card/80 px-4 py-3 sm:flex-row sm:items-center sm:justify-between sm:gap-4"
            >
              <p className="min-w-0 text-sm text-muted-foreground">
                <span className="font-medium text-foreground">
                  {community_shell_daemon_update_status_ready()}
                </span>{" "}
                {community_machines_ready_for_bots_suffix()}
              </p>
              <Button
                variant="secondary"
                size="sm"
                className="w-fit shrink-0 px-3"
                onClick={() => {
                  trackEmptyStateCtaClick("machines", "ready_for_bots", "create_bot", {
                    preview: isPreview,
                  })
                  trackAnalyticsEvent({
                    kind: "interaction",
                    name: "machines.ready_for_bots_click",
                    surface: "machines",
                    target: "create_bot",
                  })
                  getCommunityRuntime(queryClient).ui.get().uiHandlers.navigatePath?.("/c/me/bots")
                }}
              >
                {community_bots_create_title()}
                <ArrowRight className="size-3.5" aria-hidden="true" />
              </Button>
            </div>
          ) : null}

          {!isEmpty ? (
            <div className="flex flex-col gap-3">
              {machines.map((m) => (
                <MachineCard
                  key={m.id}
                  machine={m}
                  onDelete={() => setConfirmDelete(m)}
                  onReconnect={() => openReconnect(m)}
                  reconnecting={localDaemonState.reconnectingMachineIds.has(m.id)}
                  onStop={isPresenceOnline(m.status) ? () => setStopMachineId(m.id) : undefined}
                  stopping={pendingCommands.get(m.id) === "stop"}
                  onRefresh={isPresenceOnline(m.status) ? () => setRefreshMachineId(m.id) : undefined}
                  refreshing={pendingCommands.get(m.id) === "refresh"}
                  suppressEmptyRuntimeNotice={showNeedsAgentStrip}
                  verifiedOwnerRoot={verifiedOwnerRoot}
                  onUpdate={
                    canUpdateMachine(m, latestVersion, controllerMode)
                      ? () => setConfirmUpdate(m)
                      : undefined
                  }
                  updating={isMachineUpdateActive(updateEntries.get(m.id))}
                  latestRuntimeVersions={latestRuntimeVersions}
                  onTriggerRuntimeUpdate={triggerRuntimeUpdate}
                  onTriggerMachineRuntimeUpdates={triggerMachineRuntimeUpdates}
                />
              ))}
            </div>
          ) : null}

          {isEmpty ? (
            <div
              data-slot="empty-state"
              data-testid={tid.machinesWebEmptyState}
              className="flex flex-1 flex-col items-center justify-center gap-4 px-4 py-12 text-center"
            >
              <div className="w-full max-w-70 overflow-hidden rounded-xl border border-border/60 bg-muted/40">
                <div className="aspect-200/130 w-full">
                  <MachineConnectTile />
                </div>
              </div>
              <div className="flex flex-col items-center gap-1.5">
                <h2 className="text-lg font-medium tracking-tight text-foreground">
                  {isMobilePairing
                    ? msg.community_machines_list_connect_computer()
                    : msg.home_demo_no_machines()}
                </h2>
                <p className="max-w-sm text-sm leading-relaxed text-muted-foreground">
                  {isMobilePairing
                    ? msg.community_machines_run_bots_tagline()
                    : msg.community_machines_list_empty_desc()}
                </p>
              </div>
              {isMobilePairing ? (
                <div
                  data-slot="empty-state-action"
                  data-onboarding-target="connect-machine"
                  className="mt-1 flex w-full max-w-xs flex-col items-stretch gap-2.5"
                >
                  <Button
                    type="button"
                    data-testid={tid.machineMobileShareLink}
                    size="lg" className="px-4"
                    onClick={() => { void handleShareDesktopLink() }}
                  >
                    {shareFeedback ? (
                      <Check aria-hidden="true" className="size-4" />
                    ) : canShareDesktopLink ? (
                      <Share aria-hidden="true" className="size-4" />
                    ) : (
                      <Copy aria-hidden="true" className="size-4" />
                    )}
                    <span>
                      {shareFeedback === "shared"
                        ? msg.community_machines_link_shared()
                        : shareFeedback === "copied"
                          ? msg.tools_shell_link_copied()
                          : canShareDesktopLink
                            ? msg.community_machines_send_desktop_link()
                            : msg.community_machines_copy_desktop_link()}
                    </span>
                  </Button>
                  <Button
                    type="button"
                    variant="outline"
                    data-testid={tid.machinePairOpen}
                    size="lg" className="px-4"
                    onClick={() => {
                      trackEmptyStateCtaClick("machines", "empty_mobile", "computer_nearby", {
                        preview: isPreview,
                      })
                      trackMobilePairingAction("machines_empty", "computer_nearby")
                      openPair()
                    }}
                    disabled={capacityPending}
                  >
                    {community_machines_mobile_computer_nearby()}
                  </Button>
                </div>
              ) : (
                <div
                  data-slot="empty-state-action"
                  data-onboarding-target="connect-machine"
                  className="mt-1 flex flex-wrap items-center justify-center gap-3"
                >
                  <Button
                    data-testid={tid.machinePairOpen}
                    size="lg" className="px-4"
                    onClick={() => {
                      trackEmptyStateCtaClick("machines", "empty_desktop", "connect_machine", {
                        preview: isPreview,
                      })
                      openPair()
                    }}
                    disabled={capacityPending}
                  >
                    {home_demo_connect_machine_short()}
                  </Button>
                  {!isDesktopApp ? (
                    <Button
                      variant="outline"
                      nativeButton={false}
                      data-testid={tid.machineEmptyDownloadDesktop}
                      size="lg" className="px-4"
                      render={
                        <a
                          href="/download"
                          target="_blank"
                          rel="noopener noreferrer"
                          onClick={(event) => {
                            trackEmptyStateCtaClick("machines", "empty_desktop", "download_desktop", {
                              preview: isPreview,
                            })
                            trackDesktopDownloadClicked({ surface: "machines_empty", platform: "unknown", delivery: "download_page" })
                            void handleMessageExternalLinkClick(event, event.currentTarget.href)
                          }}
                        />
                      }
                    >
                      <DesktopPlatformIcon
                        platform={
                          downloadEnvironment.platform === "macos"
                          || downloadEnvironment.platform === "windows"
                          || downloadEnvironment.platform === "linux"
                            ? downloadEnvironment.platform
                            : "unknown"
                        }
                        className="size-4"
                      />
                      {agents_hub_cta_download()}
                      <ArrowUpRight aria-hidden="true" className="size-4" />
                    </Button>
                  ) : null}
                </div>
              )}
            </div>
          ) : null}
        </div>
      </ScrollArea>
      {limitDialog}
      <MachineHelpGallery
        loadControl={overlayLoad(() => setHelpOpen(false), helpOpen)}
        open={helpOpen}
        onOpenChange={setHelpOpen}
      />
      <MobileSignInDialog
        loadControl={overlayLoad(() => setMobileSignInOpen(false), mobileSignInOpen)}
        open={mobileSignInOpen}
        onOpenChange={setMobileSignInOpen}
      />
      <AgentInstallDialog
        loadControl={overlayLoad(() => setInstallAgentOpen(false), installAgentOpen)}
        open={installAgentOpen}
        onOpenChange={setInstallAgentOpen}
        initialAgentId={installAgentId}
        machines={machines}
        onRefreshMachines={refreshMachinesForInstall}
      />
      <PairMachineSheet
        onLimitReached={onLimitReached}
        open={pairOpen}
        onOpenChange={closePair}
        pendingTokenId={pendingTokenId}
        setPendingTokenId={handleSetPendingTokenId}
        onResetPairing={resetPairing}
        connectedHostname={connectedHostname}
        daemonVersion={latestVersion}
        existingMachines={machines}
        mode={pairMode}
      />
      <MachineRefreshDialog
        machine={confirmRefresh}
        onOpenChange={(open) => !open && setRefreshMachineId(null)}
        onConfirm={(machine) => {
          setRefreshMachineId(null)
          void dispatchMachineCommand(machine, "refresh")
        }}
      />
      <MachineUpdateDialog
        machine={confirmUpdate}
        onOpenChange={(open) => !open && setConfirmUpdate(null)}
        onConfirm={onConfirmUpdate}
      />
      <ConfirmDialog
        alert
        open={Boolean(confirmStop)}
        onOpenChange={(open) => !open && setStopMachineId(null)}
        title={community_machines_disconnect_title({
          name: confirmStop ? machineName(confirmStop) : msg.community_machines_this_computer(),
        })}
        description={community_machines_disconnect_dialog_desc()}
        cancelLabel={common_action_cancel()}
        confirmLabel={community_machines_disconnect_action()}
        onConfirm={() => {
          if (!confirmStop) return
          const target = confirmStop
          setStopMachineId(null)
          void dispatchMachineCommand(target, "stop")
        }}
      />
      <MachineDeleteDialog
        open={Boolean(confirmDelete)}
        hostname={confirmDelete?.hostname || msg.community_bots_machine_label()}
        blockedBots={botsToDelete}
        onOpenChange={(open) => !open && setConfirmDelete(null)}
        onManageBots={() => {
          const machineId = confirmDelete?.id
          setConfirmDelete(null)
          getCommunityRuntime(queryClient).ui.get().uiHandlers.navigatePath?.(
            machineId ? `/c/me/bots?machineId=${machineId}` : "/c/me/bots",
          )
        }}
        onDelete={() => {
          void onConfirmDelete()
        }}
      />
    </div>
  )
}
