"use client"

import { useCallback, useRef, useState } from "react"
import { useMutation, useQuery } from "@tanstack/react-query"
import { tauriInvoke } from "@alook/shared"
import { toast } from "sonner"
import { Loader2, Monitor } from "@/components/icons/lucide"
import { Button } from "@/components/ui/button"
import { useCommunityMutationOrigin } from "@/hooks/community/community-origin"
import { useCommunityViewSource } from "@/hooks/community/use-community-view-source"
import { DESKTOP_CONNECT_TIMEOUT_MS } from "@/components/community/machines/pair-machine-sheet"
import { tid } from "@/lib/community/testids"
import { OnboardingProgress } from "./onboarding-surface"

type DaemonRuntimeCapability = {
  available: boolean
  reason: string | null
  nodeVersion: string | null
}

function nativeErrorMessage(error: unknown, fallback: string): string {
  if (typeof error === "string" && error.trim()) return error.trim()
  if (error instanceof Error && error.message) return error.message
  return fallback
}

export function OnboardingDesktopConnect({
  onChooseAnotherComputer,
  onLimitReached,
}: {
  onChooseAnotherComputer: () => void
  onLimitReached?: () => void
}) {
  const origin = useCommunityMutationOrigin()
  const source = useCommunityViewSource("onboarding-desktop-connect", true)
  const capability = useQuery({
    queryKey: ["community", "daemon-runtime-capability"],
    enabled: source.online,
    gcTime: 0,
    retry: false,
    queryFn: async ({ signal }) => {
      const token = origin.begin().token
      origin.assert(token)
      try {
        const result = await tauriInvoke<DaemonRuntimeCapability>("daemon_runtime_capability")
        origin.assert(token)
        if (signal.aborted) throw new DOMException("Cancelled native runtime check", "AbortError")
        return result
      } catch (error) {
        origin.assert(token)
        if (signal.aborted) throw new DOMException("Cancelled native runtime check", "AbortError")
        throw error
      }
    },
  })
  const runtimeCapability = capability.data ?? (capability.error ? {
    available: false,
    reason: nativeErrorMessage(capability.error, "Alook couldn't check Node.js and npm on this computer."),
    nodeVersion: null,
  } : null)
  const checkingRuntime = capability.isPending

  const launch = useMutation({
    gcTime: 0,
    mutationKey: ["community", "onboarding-desktop-connect"],
    mutationFn: async ({ token, assert }: {
      token: ReturnType<typeof origin.begin>["token"]
      assert: ReturnType<typeof source.capture>
    }) => {
      assert()
      const pair = await origin.request<{ tokenId: string; expiresAt: string }>(
        token,
        "/api/community/machines/pair",
        { method: "POST", signal: assert.signal, assertActive: assert },
      )
      assert()
      const result = await tauriInvoke<{ success: boolean; message: string }>("daemon_pair", {
        machineKey: pair.tokenId,
        machineId: null,
      })
      assert()
      if (!result.success) throw new Error(result.message || "The local connector did not start")
      return pair
    },
  })

  const [connectTimedOut, setConnectTimedOut] = useState(false)
  const connectTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null)
  const clearConnectTimer = useCallback(() => {
    if (connectTimerRef.current !== null) {
      clearTimeout(connectTimerRef.current)
      connectTimerRef.current = null
    }
  }, [])

  const currentLaunch = launch.variables?.assert.signal === source.signal
  const connecting = currentLaunch && launch.isPending
  const started = currentLaunch && launch.isSuccess
  const connectTimedOutActive = connectTimedOut && started
  const launchError = currentLaunch && launch.error && !(launch.error instanceof DOMException && launch.error.name === "AbortError")
    ? nativeErrorMessage(launch.error, "Couldn't start the local connector.")
    : null

  const connectThisComputer = async () => {
    if (connecting || !runtimeCapability?.available) return
    clearConnectTimer()
    setConnectTimedOut(false)
    const assert = source.tryCapture()
    if (!assert) return
    try {
      const token = origin.begin().token
      assert()
      await launch.mutateAsync({ token, assert })
      assert()
      toast.success("This computer is connecting")
      const timer = setTimeout(() => {
        connectTimerRef.current = null
        try {
          assert()
          setConnectTimedOut(true)
        } catch {}
      }, DESKTOP_CONNECT_TIMEOUT_MS)
      connectTimerRef.current = timer
      assert.signal.addEventListener("abort", () => {
        clearTimeout(timer)
        if (connectTimerRef.current === timer) connectTimerRef.current = null
      }, { once: true })
    } catch (error) {
      try { assert() } catch { return }
      if (error instanceof Error && error.message === "MACHINE_LIMIT_REACHED" && onLimitReached) {
        onLimitReached()
        return
      }
      if (!(error instanceof DOMException && error.name === "AbortError")) {
        toast.error(nativeErrorMessage(error, "Couldn't start the connector. Try connecting another computer instead."))
      }
    }
  }

  const showHint = checkingRuntime || !runtimeCapability?.available || Boolean(launchError) || connectTimedOutActive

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
          disabled={checkingRuntime || !runtimeCapability?.available || connecting || (started && !connectTimedOutActive)}
          onClick={() => void connectThisComputer()}
        >
          {connecting || (started && !connectTimedOutActive)
            ? <Loader2 aria-hidden className="size-4 animate-spin motion-reduce:animate-none" />
            : <Monitor aria-hidden className="size-4" />}
          {connecting
            ? "Connecting…"
            : connectTimedOutActive
              ? "Retry connection"
              : started
                ? "Connecting…"
                : "Connect this computer"}
        </Button>
        {showHint ? (
          <p
            data-testid={tid.machinePairRuntimeHint}
            role={launchError || connectTimedOutActive || runtimeCapability?.reason ? "status" : undefined}
            className="wrap-break-word text-sm leading-relaxed text-muted-foreground"
          >
            {launchError
              ? `${launchError} You can also connect another computer below.`
              : connectTimedOutActive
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
