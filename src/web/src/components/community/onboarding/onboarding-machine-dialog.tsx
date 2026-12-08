"use client"

import { useCreateAtom } from "@tanstack/react-store";
import { useCallback, useEffect, useMemo, useState } from "react"
import { useMutation, useQueryClient } from "@tanstack/react-query"
import { useCommunityMutationOrigin } from "@/hooks/community/community-origin"
import { useCommunityViewSource } from "@/hooks/community/use-community-view-source"
import { isPresenceOnline, isTauri } from "@alook/shared"
import { Check, ChevronDown, CircleAlert, Copy, Mail, Smartphone } from "@/components/icons/lucide";
import { toast } from "sonner"
import { getCommunityRuntime } from "@/stores/community/runtime"

import {
  buildPairCommand,
  PairMachineSteps,
} from "@/components/community/machines/pair-machine-sheet"
import { ProviderLogo } from "@/components/provider-logo"
import { Button, buttonVariants } from "@/components/ui/button"
import { ScrollArea } from "@/components/ui/scroll-area"
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
  OnboardingProgress,
} from "./onboarding-surface"
import { useJoinServer } from "@/hooks/community/mutations/servers"
import { useMachines } from "@/hooks/community/use-machines"
import { buildRuntimeFixPrompt } from "@/lib/community/fix-prompt"
import { runtimeLabel, visibleRuntimes } from "@/lib/community/runtime-label"
import { tid } from "@/lib/community/testids"

const MOBILE_LAPTOP_MAILTO =
  "mailto:?subject=Connect%20Alook%20on%20my%20computer&body=Open%20https%3A%2F%2Falook.ai%2Fc%2Fme%2Fmachines%20on%20your%20computer%20to%20connect%20your%20AI%20agent%20to%20Alook."

export function OnboardingMachineDialog({
  open,
  harness,
  harnessLabel,
  totalSteps = 3,
  onConnected,
  onChooseAnotherHarness,
  onSwitchHarness,
  onManageMachines,
  onExploreDemo,
  onExit,
  onAgentSetup,
  previewConnectedMachine,
  previewCommand,
}: {
  open: boolean
  harness: string
  harnessLabel: string
  totalSteps?: number
  onConnected: (machineId: string) => void
  onChooseAnotherHarness: () => void
  onSwitchHarness?: (harnessId: string) => void
  onManageMachines: () => void
  onExploreDemo?: () => void
  onExit?: () => void
  onAgentSetup?: () => void
  previewConnectedMachine?: { id: string; hostname: string }
  previewCommand?: string
}) {
  const origin = useCommunityMutationOrigin()
  const queryClient = useQueryClient()
  const joinSupport = useJoinServer()
  const source = useCommunityViewSource(`onboarding-machine:${harness}`, open)
  const { machines, isSuccess, refetch } = useMachines({
    enabled: open, subscribed: open,
    refetchInterval: (query) => open && !previewConnectedMachine && !previewCommand && !query.state.data?.machines.some((machine) => isPresenceOnline(machine.status) && machine.availableRuntimes?.some((runtime) => runtime.id === harness && runtime.status !== "unhealthy")) ? 2000 : false,
  })
  const connectedMachine = useMemo(
    () => machines.find((machine) => isPresenceOnline(machine.status)),
    [machines],
  )
  const onlineMachine = useMemo(
    () => machines.find((machine) =>
      isPresenceOnline(machine.status) &&
      machine.availableRuntimes?.some((runtime) => runtime.id === harness && runtime.status !== "unhealthy")
    ),
    [harness, machines],
  )
  const unavailableMachine = !previewConnectedMachine && !onlineMachine ? connectedMachine : null
  const runtimeError = unavailableMachine?.availableRuntimes?.find((runtime) => runtime.id === harness)?.lastError
  const alternativeRuntimes = useMemo(
    () =>
      visibleRuntimes(unavailableMachine?.availableRuntimes ?? []).filter(
        (runtime) => runtime.id !== harness && runtime.status !== "unhealthy",
      ),
    [unavailableMachine, harness],
  )
  const [copiedFixPrompt, setCopiedFixPrompt] = useState(false)
  const [detailsOpen, setDetailsOpen] = useState(false)
  const copyFixPrompt = async () => {
    const prompt = buildRuntimeFixPrompt({
      runtimeLabel: harnessLabel,
      runtimeId: harness,
      machineName: unavailableMachine?.hostname,
      error: runtimeError,
    })
    try {
      await navigator.clipboard.writeText(prompt)
      setCopiedFixPrompt(true)
      toast.success("Fix prompt copied")
    } catch {
      toast.error("Copy failed")
    }
  }
  const autoMint = useCreateAtom<AbortSignal | null>(null)
  const autoAdvance = useCreateAtom<AbortSignal | null>(null)
  const readyMachineId = previewConnectedMachine?.id ?? onlineMachine?.id
  useEffect(() => {
    if (!open) { autoAdvance.set(null); return }
    if (!readyMachineId || autoAdvance.get() === source.signal) return
    const assert = source.tryCapture()
    if (!assert) return
    assert()
    autoAdvance.set(source.signal)
    onConnected(readyMachineId)
  }, [open, readyMachineId, source, onConnected, autoAdvance])
  const generation = useMutation({
    mutationKey: ["community", "onboarding-machine-pair", harness], gcTime: 0,
    mutationFn: async ({ token, assert }: { token: ReturnType<typeof origin.begin>["token"]; assert: ReturnType<typeof source.capture> }) => {
      assert()
      const result = await origin.request<{ tokenId: string; expiresAt: string }>(token, "/api/community/machines/pair", { method: "POST", signal: assert.signal, assertActive: assert })
      assert()
      return result
    },
  })
  const currentGeneration = generation.variables?.assert.signal === source.signal
  const generating = currentGeneration && generation.isPending
  const tokenId = currentGeneration ? generation.data?.tokenId : undefined
  const error = currentGeneration ? generation.error : null
  const machineLimitReached = error instanceof Error && error.message === "MACHINE_LIMIT_REACHED"
  const generateError = error && !machineLimitReached && !(error instanceof DOMException && error.name === "AbortError") ? "Couldn’t prepare the command. Try again." : null
  const mutateGeneration = generation.mutateAsync
  const generateCommand = useCallback(async () => {
    if (generating || queryClient.getMutationCache().find({ mutationKey: ["community", "onboarding-machine-pair", harness], status: "pending", predicate: (mutation) => (mutation.state.variables as { assert?: { signal: AbortSignal } } | undefined)?.assert?.signal === source.signal })) return
    const assert = source.tryCapture()
    if (!assert) return
    try {
      const token = origin.begin().token
      assert()
      await mutateGeneration({ token, assert })
    }
    catch (error) {
      try { assert() } catch { return }
      if (error instanceof Error && error.message === "MACHINE_LIMIT_REACHED") void refetch({ cancelRefetch: false })
    }
  }, [generating, queryClient, harness, origin, source, mutateGeneration, refetch])

  useEffect(() => {
    if (!open) { autoMint.set(null); return }
    if (
      autoMint.get() === source.signal ||
      !isSuccess ||
      connectedMachine ||
      previewConnectedMachine ||
      previewCommand ||
      tokenId ||
      generating ||
      machineLimitReached ||
      generateError
    ) return
    if (!source.tryCapture()) return
    autoMint.set(source.signal)
    void generateCommand()
  }, [
    generateCommand,
    generateError,
    generating,
    isSuccess,
    machineLimitReached,
    connectedMachine,
    open,
    previewConnectedMachine,
    previewCommand,
    tokenId,
    source,
    autoMint,
  ])

  const joinAlookSupport = async () => {
    if (joinSupport.isPending) return
    const assert = source.capture()
    assert()
    try {
      await joinSupport.mutateAsync({ inviteCode: "nC7ax53lwm" })
      assert()
      toast.success("Joined Alook Support")
    } catch {
      try { assert() } catch { return }
    }
  }

  const command = tokenId ? buildPairCommand(tokenId) : ""
  const displayedCommand = previewConnectedMachine
    ? "npx --yes @alook/daemon@latest daemon start --machine-key preview-machine-key"
    : previewCommand ?? command
  const copyCommand = async () => {
    if (!displayedCommand) return
    const assert = source.capture()
    assert()
    try {
      await navigator.clipboard.writeText(displayedCommand)
      assert()
      toast.success("Command copied")
    } catch {
      try { assert() } catch { return }
      toast.error("Copy failed")
    }
  }

  return (
    <Dialog open={open} onOpenChange={(nextOpen) => { if (!nextOpen) onExit?.() }}>
      <DialogContent
        data-testid={tid.onboardingMachineDialog}
        showCloseButton={Boolean(onExit)}
        className="flex max-h-[calc(var(--app-overlay-safe-height)-2rem)] flex-col gap-0 overflow-hidden border-0 p-0 shadow-(--e2) ring-0 sm:max-w-lg"
      >
        <ScrollArea
          className="flex min-h-0 flex-1 flex-col"
          viewportClassName="min-h-0 flex-1 overflow-x-hidden overflow-y-auto"
        >
        <DialogHeader className="min-w-0 gap-4 px-4 pt-4 pb-4 sm:px-6 sm:pt-6 sm:pb-6">
          <OnboardingProgress current={2} total={totalSteps} />
          <div className="flex flex-col gap-2">
            <DialogTitle className="flex flex-wrap items-center gap-x-2 text-2xl leading-tight font-semibold tracking-tight">
              {unavailableMachine ? (
                <>{harnessLabel} isn’t ready</>
              ) : (
                <>
                  <span>Connect your</span>
                  <span className="inline-flex items-center gap-2 whitespace-nowrap">
                    <ProviderLogo provider={harness} className="size-5" />
                    {harnessLabel}
                  </span>
                  <span>computer</span>
                </>
              )}
            </DialogTitle>
            <DialogDescription className={unavailableMachine ? "flex items-center gap-2 text-sm leading-relaxed" : "max-w-[52ch] leading-relaxed"}>
              {unavailableMachine ? (
                <>Computer is connected<Check aria-hidden className="size-4 shrink-0" /></>
              ) : "Run this once in Terminal. Setup continues automatically once your computer connects."}
            </DialogDescription>
          </div>
        </DialogHeader>

        <div className="flex min-w-0 flex-col gap-4 px-4 pb-4 sm:px-6 sm:pb-6">
          {!unavailableMachine && !machineLimitReached ? (
            <div className="flex flex-col gap-2.5 rounded-lg border border-border/60 bg-muted/40 p-3 text-xs leading-relaxed text-muted-foreground sm:hidden">
              <div className="flex items-center gap-2 text-foreground">
                <Smartphone aria-hidden="true" className="size-3.5 shrink-0" />
                <span className="font-medium">On your phone?</span>
              </div>
              <p>Send yourself a link to connect your computer later, or explore a live room first.</p>
              <div className="flex flex-wrap gap-2">
                <a
                  href={MOBILE_LAPTOP_MAILTO}
                  className={buttonVariants({ variant: "outline", size: "sm", className: "h-9 gap-1.5" })}
                >
                  <Mail aria-hidden="true" className="size-3.5" />
                  Email laptop link
                </a>
                {onExploreDemo ? (
                  <Button type="button" variant="secondary" size="sm" className="h-9" onClick={onExploreDemo}>
                    Explore demo first
                  </Button>
                ) : null}
              </div>
            </div>
          ) : null}
          {unavailableMachine ? (
            <section data-testid={tid.onboardingRuntimeUnavailable} className="flex flex-col gap-4" role="status">
              <div className="flex flex-col gap-3 rounded-lg bg-muted/40 p-4">
                <div className="flex flex-col gap-1">
                  <p className="text-sm font-medium text-foreground">Couldn’t find {harnessLabel} on this computer</p>
                  <p className="text-sm leading-relaxed text-muted-foreground">
                    Make sure {harnessLabel} is installed and signed in, then restart the connector. Setup continues automatically once it’s ready.
                  </p>
                </div>
                <div className="flex flex-wrap items-center gap-2">
                  <Button
                    type="button"
                    variant="outline"
                    className="gap-1.5"
                    onClick={() => void copyFixPrompt()}
                  >
                    {copiedFixPrompt ? <Check className="size-3.5" aria-hidden /> : <Copy className="size-3.5" aria-hidden />}
                    {copiedFixPrompt ? "Copied fix prompt" : "Copy fix prompt for your AI agent"}
                  </Button>
                </div>
                {runtimeError ? (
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
                        className={`size-3.5 shrink-0 transition-transform duration-150 motion-reduce:transition-none ${detailsOpen ? "rotate-0" : "-rotate-90"}`}
                      />
                      Technical details
                    </Button>
                    {detailsOpen ? (
                      <code className="block rounded-md bg-background/60 p-2 font-mono text-xs leading-relaxed wrap-anywhere text-destructive">
                        {runtimeError}
                      </code>
                    ) : null}
                  </div>
                ) : null}
              </div>
              {alternativeRuntimes.length > 0 && onSwitchHarness ? (
                <div className="flex flex-col gap-2">
                  <p className="text-xs font-medium text-muted-foreground">
                    Or switch to an AI agent already ready on this machine
                  </p>
                  <div className="flex flex-wrap gap-2">
                    {alternativeRuntimes.map((runtime) => (
                      <Button
                        key={runtime.id}
                        type="button"
                        variant="outline"
                        className="gap-2"
                        onClick={() => onSwitchHarness(runtime.id)}
                      >
                        <ProviderLogo provider={runtime.id} className="size-3.5" />
                        Use {runtimeLabel(runtime.id)}
                      </Button>
                    ))}
                  </div>
                </div>
              ) : null}
              {joinSupport.isError ? (
                <p role="alert" className="text-sm leading-relaxed text-destructive">Couldn’t join Alook Support. Try again.</p>
              ) : joinSupport.data ? (
                <p className="text-sm leading-relaxed text-muted-foreground">You’ve joined Alook Support. Open it in a new tab to report the detection error.</p>
              ) : null}
            </section>
          ) : machineLimitReached && !onlineMachine ? (
            <section
              role="alert"
              className="flex flex-col gap-3 rounded-xl border border-warning/30 bg-warning/5 p-4"
            >
              <div className="flex items-start gap-3">
                <CircleAlert aria-hidden className="mt-0.5 size-5 shrink-0 text-warning" />
                <div className="flex min-w-0 flex-col gap-1">
                  <h3 className="text-sm font-medium text-foreground">Computer limit reached</h3>
                  <p className="text-sm leading-relaxed text-muted-foreground">
                    Your plan can’t connect another computer. Choose an AI agent on a computer that’s already connected, or manage your machines first.
                  </p>
                </div>
              </div>
              <div className="flex flex-col gap-2 sm:flex-row sm:justify-end">
                <Button type="button" variant="outline" onClick={onChooseAnotherHarness}>
                  Choose another AI agent
                </Button>
                <Button type="button" onClick={onManageMachines}>
                  Manage machines
                </Button>
              </div>
            </section>
          ) : (
            <PairMachineSteps
              command={displayedCommand}
              generating={
                !previewConnectedMachine
                && !previewCommand
                && (!isSuccess || generating || (!command && !generateError))
              }
              generationError={generateError}
              onRetry={() => void generateCommand()}
              onCopy={() => void copyCommand()}
              connectedHostname={
                previewConnectedMachine?.hostname
                  ?? (onlineMachine ? onlineMachine.hostname || "Your machine" : null)
              }
              headingAs="div"
              concise
            />
          )}

        </div>

        <DialogFooter className="m-0 rounded-b-xl border-0 bg-transparent px-4 py-4 sm:px-6">
          {onAgentSetup ? <Button type="button" variant="ghost" className="text-foreground h-11 sm:h-9" onClick={onAgentSetup}>Set up with agent</Button> : null}
          {unavailableMachine ? (
            <>
              <Button
                type="button"
                variant="outline"
                className="h-11 w-full sm:h-9 sm:w-auto"
                data-testid={tid.onboardingChooseHarness}
                onClick={onChooseAnotherHarness}
              >
                Choose another AI agent
              </Button>
              {joinSupport.data ? (
                (() => {
                  const supportHref = `/c/channels/${joinSupport.data.serverId}`
                  const nativeApp = isTauri()
                  return (
                    <a
                      href={supportHref}
                      target={nativeApp ? undefined : "_blank"}
                      rel={nativeApp ? undefined : "noopener noreferrer"}
                      data-testid={tid.onboardingOpenSupport}
                      data-variant="default"
                      data-size="default"
                      className={buttonVariants({ className: "h-11 w-full sm:h-9 sm:w-auto" })}
                      onClick={(event) => {
                        if (!nativeApp) return
                        const navigatePath = getCommunityRuntime(queryClient).ui.get().uiHandlers.navigatePath
                        onExit?.()
                        if (navigatePath) {
                          event.preventDefault()
                          navigatePath(supportHref)
                        }
                      }}
                    >
                      Open Alook Support
                    </a>
                  )
                })()
              ) : (
                <Button
                  type="button"
                  className="h-11 w-full sm:h-9 sm:w-auto"
                  data-testid={tid.onboardingJoinSupport}
                  disabled={joinSupport.isPending}
                  onClick={() => void joinAlookSupport()}
                >
                  {joinSupport.isPending ? "Joining…" : "Need Help"}
                </Button>
              )}
            </>
          ) : (
            <Button
              type="button"
              className="h-11 w-full sm:h-9 sm:w-auto"
              disabled={!previewConnectedMachine && !onlineMachine}
              onClick={() => {
                source.capture()()
                const machineId = previewConnectedMachine?.id ?? onlineMachine?.id
                if (machineId) onConnected(machineId)
              }}
            >
              Continue
            </Button>
          )}
        </DialogFooter>
        </ScrollArea>
      </DialogContent>
    </Dialog>
  )
}
