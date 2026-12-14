"use client"

import { useMemo, useState } from "react"
import { isPresenceOnline } from "@alook/shared"
import { Check, Loader2, Monitor } from "@/components/icons/lucide"
import { Button } from "@/components/ui/button"
import { useCommunityMutationOrigin } from "@/hooks/community/community-origin"
import { useCommunityViewSource } from "@/hooks/community/use-community-view-source"
import { useNotifyDesktopConnected } from "@/hooks/community/use-desktop-pair-sync"
import { useMachines, type MachineSummary } from "@/hooks/community/use-machines"
import { useDesktopMachinePair } from "@/components/community/machines/use-desktop-machine-pair"
import { tid } from "@/lib/community/testids"
import { useAcceptedMachinePairing } from "@/stores/community"
import { OnboardingProgress } from "./onboarding-surface"

export function OnboardingDesktopConnect({
  onChooseAnotherComputer,
  onConnectStart,
  onConnected,
  onLimitReached,
}: {
  onChooseAnotherComputer: () => void
  onConnectStart?: () => void
  onConnected?: (machine: MachineSummary) => void
  onLimitReached?: () => void
}) {
  const origin = useCommunityMutationOrigin()
  const source = useCommunityViewSource("onboarding-desktop-connect", true)
  const { machines } = useMachines({ enabled: false })
  const acceptedPairing = useAcceptedMachinePairing()
  const [pairSession, setPairSession] = useState<{
    signal: AbortSignal
    tokenId: string | null
    baselineOnlineIds: ReadonlySet<string>
  } | null>(null)
  const activeSession = pairSession?.signal === source.signal ? pairSession : null

  const connectedMachine = useMemo(() => {
    if (!activeSession) return null
    if (activeSession.tokenId && acceptedPairing?.tokenId === activeSession.tokenId) {
      return machines.find(
        (machine) =>
          machine.id === acceptedPairing.machineId
          && isPresenceOnline(machine.status),
      ) ?? null
    }
    return machines.find(
      (machine) =>
        isPresenceOnline(machine.status)
        && !activeSession.baselineOnlineIds.has(machine.id),
    ) ?? null
  }, [acceptedPairing, activeSession, machines])
  const connectedHostname = connectedMachine
    ? connectedMachine.hostname || "This computer"
    : null

  const {
    runtimeCapability,
    checkingRuntime,
    connecting,
    started,
    connectTimedOut,
    launchError,
    connect,
  } = useDesktopMachinePair({
    enabled: true,
    mutationKey: ["community", "onboarding-desktop-connect"],
    origin,
    source,
    connectedHostname,
    successMessage: "This computer is connecting",
    errorFallback: "Couldn't start the local connector.",
    toastErrorFallback: "Couldn't start the connector. Try connecting another computer instead.",
    onLimitReached,
  })

  useNotifyDesktopConnected(connectedMachine, source.signal, onConnected)

  const handleConnect = async () => {
    if (
      checkingRuntime
      || !runtimeCapability?.available
      || connecting
      || waitingForConnection
      || Boolean(connectedHostname)
      || !source.online
    ) {
      return
    }
    onConnectStart?.()
    const currentSignal = source.signal
    const baselineOnlineIds = new Set(
      machines
        .filter((machine) => isPresenceOnline(machine.status))
        .map((machine) => machine.id),
    )
    setPairSession({ signal: currentSignal, tokenId: null, baselineOnlineIds })
    const launched = await connect()
    if (currentSignal.aborted) return
    if (!launched) {
      setPairSession((current) => (current?.signal === currentSignal ? null : current))
      return
    }
    setPairSession((current) => (
      current?.signal === currentSignal
        ? { ...current, tokenId: launched.key }
        : current
    ))
  }

  const waitingForConnection = started && !connectTimedOut && !connectedHostname
  const showHint = checkingRuntime
    || !runtimeCapability?.available
    || Boolean(launchError)
    || connectTimedOut
    || Boolean(connectedHostname)

  return (
    <section data-testid={tid.onboardingHarnessDialog} className="w-full min-w-0">
      <div className="flex flex-col gap-4 px-4 pt-4 pb-4 sm:px-6 sm:pt-6 sm:pb-6">
        <OnboardingProgress current={1} total={2} />
        <div className="flex flex-col gap-2">
          <h2 data-slot="dialog-title" className="text-2xl leading-tight font-semibold tracking-tight text-foreground">
            Connect your first computer
          </h2>
          <p className="max-w-[56ch] text-sm leading-relaxed text-muted-foreground">
            Link this machine in one click to detect your local AI agents.
          </p>
        </div>
      </div>
      <div className="flex flex-col gap-3 px-4 pb-5 sm:px-6 sm:pb-6">
        <Button
          type="button"
          size="lg"
          data-testid={tid.machinePairDesktopConnect}
          className="h-11 w-full gap-2 sm:h-10"
          disabled={
            checkingRuntime
            || !runtimeCapability?.available
            || connecting
            || waitingForConnection
            || Boolean(connectedHostname)
          }
          onClick={() => void handleConnect()}
        >
          {connectedHostname
            ? <Check aria-hidden className="size-4" />
            : connecting || waitingForConnection
              ? <Loader2 aria-hidden className="size-4 animate-spin motion-reduce:animate-none" />
              : <Monitor aria-hidden className="size-4" />}
          {connectedHostname
            ? `Connected to ${connectedHostname}`
            : connecting || waitingForConnection
              ? "Connecting…"
              : connectTimedOut
                ? "Retry connection"
                : "Connect this computer"}
        </Button>
        {showHint ? (
          <p
            data-testid={tid.machinePairRuntimeHint}
            role={connectedHostname || launchError || connectTimedOut || runtimeCapability?.reason ? "status" : undefined}
            className="wrap-break-word text-sm leading-relaxed text-muted-foreground"
          >
            {connectedHostname
              ? `${connectedHostname} is online and ready for your AI agents.`
              : launchError
                ? `${launchError} You can also connect another computer below.`
                : connectTimedOut
                  ? "The connector started, but this machine hasn't connected yet. Retry or use manual setup below."
                  : checkingRuntime
                    ? "Checking this computer for Node.js and npm…"
                    : runtimeCapability?.reason ?? "Node.js 22.12+ and npm 10+ are required for one-click connection."}
          </p>
        ) : null}
        <Button
          type="button"
          variant="ghost"
          size="sm"
          className="h-11 w-fit self-center text-xs text-muted-foreground hover:text-foreground sm:h-9"
          onClick={onChooseAnotherComputer}
        >
          Or connect another computer
        </Button>
      </div>
    </section>
  )
}
