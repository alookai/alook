"use client"

import { Loader2, Monitor } from "@/components/icons/lucide"
import { Button } from "@/components/ui/button"
import { useCommunityMutationOrigin } from "@/hooks/community/community-origin"
import { useCommunityViewSource } from "@/hooks/community/use-community-view-source"
import { useDesktopMachinePair } from "@/components/community/machines/use-desktop-machine-pair"
import { tid } from "@/lib/community/testids"
import { OnboardingProgress } from "./onboarding-surface"

export function OnboardingDesktopConnect({
  onChooseAnotherComputer,
  onLimitReached,
}: {
  onChooseAnotherComputer: () => void
  onLimitReached?: () => void
}) {
  const origin = useCommunityMutationOrigin()
  const source = useCommunityViewSource("onboarding-desktop-connect", true)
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
    successMessage: "This computer is connecting",
    errorFallback: "Couldn't start the local connector.",
    toastErrorFallback: "Couldn't start the connector. Try connecting another computer instead.",
    onLimitReached,
  })

  const showHint = checkingRuntime || !runtimeCapability?.available || Boolean(launchError) || connectTimedOut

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
          disabled={checkingRuntime || !runtimeCapability?.available || connecting || (started && !connectTimedOut)}
          onClick={() => void connect()}
        >
          {connecting || (started && !connectTimedOut)
            ? <Loader2 aria-hidden className="size-4 animate-spin motion-reduce:animate-none" />
            : <Monitor aria-hidden className="size-4" />}
          {connecting
            ? "Connecting…"
            : connectTimedOut
              ? "Retry connection"
              : started
                ? "Connecting…"
                : "Connect this computer"}
        </Button>
        {showHint ? (
          <p
            data-testid={tid.machinePairRuntimeHint}
            role={launchError || connectTimedOut || runtimeCapability?.reason ? "status" : undefined}
            className="wrap-break-word text-sm leading-relaxed text-muted-foreground"
          >
            {launchError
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
