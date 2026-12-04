"use client"
import { ConversationResolutionErrorFrame } from "../channels/conversation-resolution-error-frame"
import { useAtom, useCreateAtom } from "@tanstack/react-store";
import { getCommunityRuntime, useCommunityRuntime } from "@/stores/community/runtime"


import { useCallback, useEffect, useRef, type ReactNode } from "react"
import { useCommunityModuleLocation } from "@/contexts/community/module-route"
import { toast } from "sonner"
import { ChevronLeft } from "@/components/icons/lucide";
import { useQueryClient, useQuery, useMutation } from "@tanstack/react-query"
import { useCommunityMutationOrigin } from "@/hooks/community/community-origin"
import { useCommunityViewSource } from "@/hooks/community/use-community-view-source"
import type { AlookMode } from "@alook/shared"
import type { MachineSummary } from "@/hooks/community/use-machines"
import {
  isPresenceOnline,
  releaseVersionGte,
  SELF_UPDATE_MIN_DAEMON_VERSION,
} from "@alook/shared"
import { Button } from "@/components/ui/button"
import { ScrollArea } from "@/components/ui/scroll-area"
import { Skeleton } from "@/components/ui/skeleton"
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
import { getErrorMessage } from "@/lib/api/client"
import { fetchLatestDaemonVersion } from "@/lib/api/config"
import { getAppMode } from "@/lib/utils"
import { machineName } from "@/lib/community/machine-name"
import { MachineCard, MachineCardFrame } from "./machine-card"
import { MachineRefreshDialog } from "./machine-refresh-dialog"
import { PairMachineSheet, type PairMachineSheetMode } from "./pair-machine-sheet"
import { ConnectTile } from "@/components/community/onboarding-tiles/connect-tile"
import { replaceMachines } from "@/lib/community/machines"
import { useMachines, machinesQueryFn } from "@/hooks/community/use-machines"
import { captureMachinesPublication, publishMachines } from "@/lib/community/machines"
import { useBots } from "@/hooks/community/use-bots"
import { useAcceptedMachinePairing } from "@/stores/community"
import { communityKeys } from "@/lib/query-keys"
import { tid } from "@/lib/community/testids"
import {
  startCommunityOnboarding,
  useCommunityOnboarding,
} from "@/lib/community-onboarding"
import { removeCommunityParam } from "@/lib/community/community-route"
import { MachineCapacityUsage, MachineLimitDialog } from "./machine-capacity"
import { GuideMeAvatarMotion } from "./guide-me-avatar-motion"
import { HOME_TAB_COLUMN_CLASS } from "../home-tab-layout"
import { useSkeletonRevealMotion } from "@/hooks/use-surface-continuity-motion"

const MACHINE_LIST_HEADING_CLASS =
  "flex flex-col items-stretch gap-4 sm:flex-row sm:items-center sm:justify-between"
const MACHINE_LIST_HEADING_COPY_CLASS = "flex min-w-0 flex-col gap-1"
const MACHINE_LIST_HEADING_ACTION_CLASS = "w-full sm:w-fit sm:shrink-0"

// Loading placeholder shaped like a real MachineCard (size-10 rounded-xl icon +
// name row + meta lines + trailing kebab slot) so the list doesn't reflow when
// data lands — replaces the old structureless muted box.
function MachineCardSkeleton() {
  return (
    <MachineCardFrame>
      <div className="flex items-start justify-between gap-3">
        <div className="flex min-w-0 flex-1 items-start gap-3">
          <Skeleton className="size-10 shrink-0 rounded-xl" />
          <div className="flex min-w-0 flex-1 flex-col gap-1">
            <Skeleton className="h-6 w-32 max-w-full rounded" />
            <Skeleton className="h-4 w-44 max-w-full rounded" />
            <Skeleton className="h-4 w-24 max-w-full rounded" />
          </div>
        </div>
        <Skeleton className="size-8 shrink-0 rounded-md" />
      </div>
    </MachineCardFrame>
  )
}

function MachineListContent({ heading, cards }: { heading: ReactNode; cards: ReactNode }) {
  return (
    <ScrollArea className="min-h-0 flex-1" viewportClassName="scroll-fade-y scroll-fade-4" contentClassName="flex flex-col gap-6 p-6">
      <div data-slot="home-tab-column" className={`${HOME_TAB_COLUMN_CLASS} flex flex-col gap-6`}>
        {heading}
        <div className="flex flex-col gap-3">{cards}</div>
      </div>
    </ScrollArea>
  )
}

function machineBackBar(onBack?: () => void, reserveBackSlot = false) {
  return onBack || reserveBackSlot ? (
    <header className="flex h-12 shrink-0 items-center gap-2 border-b border-border/40 px-6 sm:hidden">
      {onBack ? (
        <Button variant="ghost" size="icon-sm" onClick={onBack} className="text-muted-foreground hover:text-foreground" aria-label="Back">
          <ChevronLeft className="size-5" />
        </Button>
      ) : (
        <Skeleton data-slot="loading-back-placeholder" aria-hidden className="size-8 shrink-0 rounded-md" />
      )}
      <span
        data-testid={tid.machineGuideIntroSource}
        className="ml-1 truncate text-base font-semibold"
      >
        Machines
      </span>
    </header>
  ) : null
}

export function MachineListSkeleton({
  onBack,
  reserveBackSlot = false,
}: {
  onBack?: () => void
  reserveBackSlot?: boolean
} = {}) {
  return (
    <div className="flex min-h-0 flex-1 flex-col">
      {machineBackBar(undefined, reserveBackSlot || Boolean(onBack))}
      <MachineListContent
        heading={(
          <header data-slot="community-machines-heading" className={MACHINE_LIST_HEADING_CLASS}>
            <div data-slot="community-machines-heading-copy" className={MACHINE_LIST_HEADING_COPY_CLASS}>
              <Skeleton className={onBack || reserveBackSlot ? "hidden h-7 w-24 rounded sm:block" : "h-7 w-24 rounded"} />
              <Skeleton aria-hidden className="h-11 w-36 max-w-full rounded-sm sm:h-6" />
            </div>
            <div data-slot="community-machines-heading-action" className={MACHINE_LIST_HEADING_ACTION_CLASS}>
              <Skeleton className="h-11 w-full rounded-md sm:h-9 sm:w-36" />
            </div>
          </header>
        )}
        cards={(
          <>
          <MachineCardSkeleton />
          <MachineCardSkeleton />
          <MachineCardSkeleton />
          </>
        )}
      />
    </div>
  )
}

export function canUpdateMachine(
  machine: Pick<MachineSummary, "status" | "daemonVersion">,
  latestVersion: string | null,
  controllerMode: AlookMode,
): boolean {
  const currentVersion = machine.daemonVersion
  if (controllerMode === "dev" || !isPresenceOnline(machine.status) || !currentVersion || !latestVersion) {
    return false
  }
  return (
    releaseVersionGte(currentVersion, SELF_UPDATE_MIN_DAEMON_VERSION) &&
    releaseVersionGte(latestVersion, currentVersion) &&
    !releaseVersionGte(currentVersion, latestVersion)
  )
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
    <AlertDialog open={!!machine} onOpenChange={onOpenChange}>
      <AlertDialogContent>
        <AlertDialogHeader>
          <AlertDialogTitle>
            Update connector on {machine ? machineName(machine) : "this machine"}?
          </AlertDialogTitle>
          <AlertDialogDescription>
            The connector will install the latest update and restart. Active bots on this machine will pause and reconnect automatically when the update finishes.
          </AlertDialogDescription>
        </AlertDialogHeader>
        <AlertDialogFooter>
          <AlertDialogCancel onClick={() => onOpenChange(false)}>Cancel</AlertDialogCancel>
          <AlertDialogAction
            variant="destructive"
            data-testid={tid.machineUpdateConfirm}
            onClick={() => machine && onConfirm(machine)}
          >
            Install update
          </AlertDialogAction>
        </AlertDialogFooter>
      </AlertDialogContent>
    </AlertDialog>
  )
}

export function MachineList({ onBack }: { onBack?: () => void } = {}) {
  const { router, searchParams, routeCommitted } = useCommunityModuleLocation()
  const communityRuntime = useCommunityRuntime()
  const queryClient = useQueryClient()
  const origin = useCommunityMutationOrigin()
  const source = useCommunityViewSource("machine-list")
  const { machines, capacityPending, data: machinesData, isPending: queryLoading, isError: queryError, isFetching: retryingMachines, refetch: retryMachines } = useMachines()
  const machinesLoading = queryLoading || machinesData?.complete === false && machines.length === 0
  const capacity = machinesData?.machineCapacity ?? null
  const [limitOpen, setLimitOpen] = useAtom(useCreateAtom(false))
  const viewPlan = useCallback(() => {
    const next = new URL(routeCommitted ? window.location.href : `/c/me/machines?${searchParams.toString()}`, window.location.origin)
    next.searchParams.delete("billing")
    next.searchParams.set("settings", "billing")
    const href = `${next.pathname}${next.search}${next.hash}`
    if (routeCommitted) window.history.pushState(null, "", href)
    else router.push(href)
  }, [routeCommitted, router, searchParams])
  const { bots } = useBots()
  const acceptedPairing = useAcceptedMachinePairing()
  const [pairOpen, setPairOpen] = useAtom(useCreateAtom(false))
  const [pairMode, setPairMode] = useAtom(useCreateAtom<PairMachineSheetMode>({ kind: "pair" }))
  const [pendingTokenId, setPendingTokenId] = useAtom(useCreateAtom<string | null>(null))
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
  const [guideAvatarSeed, setGuideAvatarSeed] = useAtom(useCreateAtom("alook-guide"))
  const [guideIntroActive, setGuideIntroActive] = useAtom(useCreateAtom(true))
  const emptyStageRef = useRef<HTMLDivElement>(null)
  const onboardingState = useCommunityOnboarding()
  const controllerMode = getAppMode()
  const versionQuery = useQuery({ queryKey: ["community", "latest-daemon-version"], enabled: controllerMode !== "dev",
    staleTime: 300_000, queryFn: ({ signal }) => origin.run((options) => fetchLatestDaemonVersion({ ...options, signal })),
  })
  const latestVersion = versionQuery.data?.version ?? null
  const machineCommand = useMutation({ mutationKey: ["community", "machine-command"], scope: { id: "community-machine-command" },
    mutationFn: async ({ kind, id, token, assert }: { kind: "delete" | "update" | "stop" | "refresh"; id: string; token: ReturnType<typeof origin.begin>["token"]; assert: ReturnType<typeof source.capture> }) => {
      origin.assert(token)
      const key = communityKeys.machines()
      const original = captureMachinesPublication(queryClient)
      await origin.request(token, `/api/community/machines/${id}${kind === "delete" ? "" : `/${kind}`}`, { method: kind === "delete" ? "DELETE" : "POST", assertActive: assert })
      origin.assert(token)
      if (kind === "delete" && !await publishMachines(queryClient, original, (current) => current ? replaceMachines(current, current.machines.filter((row) => row.id !== id)) : current)) return
      if (queryClient.getQueryCache().get(original.query.queryHash) !== original.query) return
      await queryClient.invalidateQueries({ queryKey: key, exact: true })
      origin.assert(token)
    },
  })

  useEffect(() => {
    setGuideAvatarSeed(`alook-guide-${crypto.randomUUID()}`)
  }, [setGuideAvatarSeed])


  useEffect(() => {
    if (!pairOpen || !pendingTokenId || acceptedPairing?.tokenId !== pendingTokenId) return
    if (pairMode.kind === "reconnect" && acceptedPairing.machineId !== pairMode.machineId) return
    const justConnected = machines.find((machine) => machine.id === acceptedPairing.machineId
      && machine.lastSeenAt && isPresenceOnline(machine.status))
    if (justConnected && !connectedHostname) setConnectedHostname(justConnected.hostname || "machine")
  }, [machines, acceptedPairing, pendingTokenId, pairOpen, pairMode, connectedHostname, setConnectedHostname])

  const openPair = useCallback(() => {
    setPairMode({ kind: "pair" })
    if (!capacity) {
      void queryClient.invalidateQueries({ queryKey: communityKeys.machines() })
      toast.error("Couldn’t load your machine allowance. Refresh and try again.")
      return
    }
    if (capacity.ownedCount >= capacity.limit) {
      setLimitOpen(true)
      return
    }
    setPendingTokenId(null)
    setConnectedHostname(null)
    getCommunityRuntime(queryClient).ui.actions.setAcceptedMachinePairing(null)
    setPairOpen(true)
  }, [capacity, queryClient, setConnectedHostname, setLimitOpen, setPairMode, setPairOpen, setPendingTokenId])

  const openReconnect = useCallback((machine: MachineSummary) => {
    setPairMode({
      kind: "reconnect",
      machineId: machine.id,
      hostname: machine.hostname || "machine",
    })
    setPendingTokenId(null)
    setConnectedHostname(null)
    getCommunityRuntime(queryClient).ui.actions.setAcceptedMachinePairing(null)
    setPairOpen(true)
  }, [queryClient, setConnectedHostname, setPairMode, setPairOpen, setPendingTokenId])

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
    if (machine) openReconnect(machine)
    const search = searchParams.toString()
    const href = `/c/me/machines${search ? `?${search}` : ""}`
    router.replace(removeCommunityParam(href, "reconnect"))
  }, [routeCommitted, searchParams, machines, machinesLoading, openReconnect, router])

  const closePair = useCallback((open: boolean) => {
    setPairOpen(open)
    if (!open) {
      setPendingTokenId(null)
      setConnectedHostname(null)
      getCommunityRuntime(queryClient).ui.actions.setAcceptedMachinePairing(null)
    }
  }, [queryClient, setConnectedHostname, setPairOpen, setPendingTokenId])

  const onConfirmDelete = async () => {
    if (!confirmDelete) return
    const id = confirmDelete.id, assert = source.capture(), token = origin.begin().token
    assert()
    setConfirmDelete(null)
    try { await machineCommand.mutateAsync({ kind: "delete", id, token, assert }) }
    catch (error) {
      try { assert() } catch { return }
      if (error instanceof DOMException && error.name === "AbortError") return
      toast.error(error instanceof Error && error.message === "MACHINE_HAS_BOTS"
        ? "This machine now has bots on it — delete or move them first" : getErrorMessage(error, "Couldn't delete the machine"))
    }
  }

  const handleSetPendingTokenId = useCallback((tokenId: string | null) => {
    setPendingTokenId(tokenId)
  }, [setPendingTokenId])

  const onConfirmUpdate = async (machine: MachineSummary) => {
    const assert = source.capture(), token = origin.begin().token
    assert()
    setConfirmUpdate(null)
    try {
      await machineCommand.mutateAsync({ kind: "update", id: machine.id, token, assert })
      assert()
      toast.success("Update requested — the machine will restart and reconnect")
    } catch (error) {
      try { assert() } catch { return }
      if (!(error instanceof DOMException && error.name === "AbortError")) toast.error(getErrorMessage(error, "Couldn't start the update"))
    }
  }

  const dispatchMachineCommand = async (machine: MachineSummary, kind: "stop" | "refresh") => {
    if (!isPresenceOnline(machine.status) || pendingCommandsAtom.get().has(machine.id)) return
    const assert = source.capture(), token = origin.begin().token
    assert()
    setPendingCommands((current) => new Map(current).set(machine.id, kind))
    try {
      await machineCommand.mutateAsync({ kind, id: machine.id, token, assert })
      assert()
      toast.success(kind === "stop" ? "Disconnect requested" : "Restart requested")
    } catch (error) {
      try { assert() } catch { return }
      if (!(error instanceof DOMException && error.name === "AbortError")) toast.error(getErrorMessage(error, kind === "stop" ? "Couldn't disconnect this machine" : "Couldn't restart this machine"))
    } finally {
      setPendingCommands((current) => { const next = new Map(current); next.delete(machine.id); return next })
    }
  }

  const finishGuideIntro = useCallback(() => {
    setGuideIntroActive(false)
  }, [setGuideIntroActive])

  const botsToDelete = confirmDelete
    ? bots.filter((b) => b.machineId === confirmDelete.id)
    : []

  const backBar = machineBackBar(onBack)
  const limitDialog = <MachineLimitDialog open={limitOpen} onOpenChange={setLimitOpen} onViewPlan={viewPlan} limit={capacity?.limit ?? 0} reconnect={pairMode.kind === "reconnect"} />
  const usage = <MachineCapacityUsage summary={capacity} onViewPlan={viewPlan} />
  const onLimitReached = useCallback(async () => {
    const assert = source.capture()
    assert()
    closePair(false)
    try {
      await queryClient.query({ queryKey: communityKeys.machines(), queryFn: machinesQueryFn, staleTime: 0, select: undefined })
      assert()
      setLimitOpen(true)
    } catch {
      try { assert() } catch { return }
      toast.error("Couldn’t refresh your machine allowance. Refresh and try again.")
    }
  }, [closePair, queryClient, setLimitOpen, source])

  const contentRef = useRef<HTMLDivElement>(null)
  useSkeletonRevealMotion({ ref: contentRef, loading: machinesLoading })

  if (machinesLoading) {
    return <MachineListSkeleton onBack={onBack} />
  }

  if (queryError && machinesData === undefined) return <ConversationResolutionErrorFrame as="div" title="Couldn't load your machines" retrying={retryingMachines} onRetry={() => { void retryMachines() }} />

  if (machines.length === 0) {
    return (
      <div ref={contentRef} className="flex min-h-0 flex-1 flex-col">
        {backBar}
        <div ref={emptyStageRef} data-slot="empty-state" className="flex flex-1 flex-col items-center justify-center gap-4 p-12 text-center">
          <div className="w-full max-w-70 overflow-hidden rounded-xl">
            <div className="aspect-200/130 w-full">
              <ConnectTile />
            </div>
          </div>
          <div className="flex flex-col gap-1">
            <h2 className="text-lg font-medium text-foreground">No machines yet</h2>
            <p className="max-w-md text-sm text-muted-foreground">
              Connect a machine and your bots run on it always-on — reach them from
              your phone or anywhere, wherever you sign in.
            </p>
          </div>
          {/* Room for the Guide me orbit: its avatar circles just outside the
              button, so the row keeps clear of the copy above and the Connect
              key beside it (QA #2). */}
          <div className="mt-3 flex items-center gap-6">
            <Button
              data-onboarding-target="connect-machine"
              data-testid={tid.machinePairOpen}
              onClick={openPair}
              disabled={capacityPending}
            >
              Connect a machine
            </Button>
            <span className="community-guide-me">
              {onboardingState === null ? (
                <GuideMeAvatarMotion
                  seed={guideAvatarSeed}
                  intro={guideIntroActive}
                  stageRef={emptyStageRef}
                  onIntroComplete={finishGuideIntro}
                />
              ) : null}
              <Button
                data-testid={tid.onboardingStart}
                variant="ghost"
                onClick={() => startCommunityOnboarding(communityRuntime)}
              >
                Guide me
              </Button>
            </span>
          </div>
          {usage}
        </div>
        {limitDialog}
        <PairMachineSheet
          onLimitReached={onLimitReached}
          open={pairOpen}
          onOpenChange={closePair}
          pendingTokenId={pendingTokenId}
          setPendingTokenId={handleSetPendingTokenId}
          connectedHostname={connectedHostname}
          mode={pairMode}
        />
      </div>
    )
  }

  return (
    <div ref={contentRef} className="flex min-h-0 flex-1 flex-col">
      {backBar}
      <MachineListContent
        heading={(
          <header data-slot="community-machines-heading" className={MACHINE_LIST_HEADING_CLASS}>
            <div data-slot="community-machines-heading-copy" className={MACHINE_LIST_HEADING_COPY_CLASS}>
              <h1 className={onBack ? "hidden text-xl font-medium text-foreground sm:block" : "text-xl font-medium text-foreground"}>Machines</h1>
              {usage}
            </div>
            <div
              data-slot="community-machines-heading-action"
              data-onboarding-target="connect-machine"
              className={MACHINE_LIST_HEADING_ACTION_CLASS}
            >
              <Button
                data-testid={tid.machinePairOpen}
                className="min-h-11 w-full sm:min-h-9 sm:w-auto"
                onClick={openPair}
              disabled={capacityPending}
              >
                Connect a machine
              </Button>
            </div>
          </header>
        )}
        cards={machines.map((m) => (
          <MachineCard
            key={m.id}
            machine={m}
            onDelete={() => setConfirmDelete(m)}
            onReconnect={() => openReconnect(m)}
            onStop={isPresenceOnline(m.status) ? () => setStopMachineId(m.id) : undefined}
            stopping={pendingCommands.get(m.id) === "stop"}
            onRefresh={isPresenceOnline(m.status) ? () => setRefreshMachineId(m.id) : undefined}
            refreshing={pendingCommands.get(m.id) === "refresh"}
            onUpdate={
              canUpdateMachine(m, latestVersion, controllerMode)
                ? () => setConfirmUpdate(m)
                : undefined
            }
          />
        ))}
      />
      {limitDialog}
      <PairMachineSheet
        onLimitReached={onLimitReached}
        open={pairOpen}
        onOpenChange={closePair}
        pendingTokenId={pendingTokenId}
        setPendingTokenId={handleSetPendingTokenId}
        connectedHostname={connectedHostname}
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
      <AlertDialog open={Boolean(confirmStop)} onOpenChange={(open) => !open && setStopMachineId(null)}>
        <AlertDialogContent>
          <AlertDialogHeader>
            <AlertDialogTitle>
              Disconnect {confirmStop ? machineName(confirmStop) : "this machine"}?
            </AlertDialogTitle>
            <AlertDialogDescription>
              Bots running on this machine will go offline until you reconnect it.
            </AlertDialogDescription>
          </AlertDialogHeader>
          <AlertDialogFooter>
            <AlertDialogCancel>Cancel</AlertDialogCancel>
            <AlertDialogAction
              variant="destructive"
              onClick={() => {
                if (!confirmStop) return
                const target = confirmStop
                setStopMachineId(null)
                void dispatchMachineCommand(target, "stop")
              }}
            >
              Disconnect
            </AlertDialogAction>
          </AlertDialogFooter>
        </AlertDialogContent>
      </AlertDialog>
      <AlertDialog
        open={!!confirmDelete}
        onOpenChange={(o) => !o && setConfirmDelete(null)}
      >
        <AlertDialogContent>
          <AlertDialogHeader>
            <AlertDialogTitle>
              {botsToDelete.length > 0
                ? `Can't delete ${confirmDelete?.hostname || "machine"}`
                : `Delete ${confirmDelete?.hostname || "machine"}?`}
            </AlertDialogTitle>
            <AlertDialogDescription>
              {botsToDelete.length > 0 ? (
                <>
                  This machine still has{" "}
                  {botsToDelete.length === 1
                    ? `a bot ("${botsToDelete[0].name}")`
                    : `${botsToDelete.length} bots (${botsToDelete
                      .map((b) => b.name)
                      .join(", ")})`}{" "}
                  running on it. Delete {botsToDelete.length === 1 ? "it " : "them "} from the
                  My Bots page first — machines can&apos;t be deleted while they still have
                  bots on them.
                </>
              ) : (
                "The connector on this machine will disconnect right away. You'll need to connect it again if you want to use it later."
              )}
            </AlertDialogDescription>
          </AlertDialogHeader>
          <AlertDialogFooter>
            {botsToDelete.length > 0 ? (
              <>
                <AlertDialogCancel>Close</AlertDialogCancel>
                <AlertDialogAction
                  onClick={() => {
                    const machineId = confirmDelete?.id
                    setConfirmDelete(null)
                    getCommunityRuntime(queryClient).ui.get().uiHandlers.navigatePath?.(
                      machineId
                        ? `/c/me/bots?machineId=${machineId}`
                        : "/c/me/bots"
                    )
                  }}
                >
                  Manage bots
                </AlertDialogAction>
              </>
            ) : (
              <>
                <AlertDialogCancel>Cancel</AlertDialogCancel>
                <AlertDialogAction
                  onClick={onConfirmDelete}
                  variant="destructive"
                >
                  Delete
                </AlertDialogAction>
              </>
            )}
          </AlertDialogFooter>
        </AlertDialogContent>
      </AlertDialog>
    </div>
  )
}
