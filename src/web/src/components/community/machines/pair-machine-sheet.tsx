"use client"

import { PresenceStatus } from "../presence-status"
import { useCreateAtom } from "@tanstack/react-store";
import { useMutation } from "@tanstack/react-query"
import { useCommunityMutationOrigin } from "@/hooks/community/community-origin"
import { useCommunityViewSource } from "@/hooks/community/use-community-view-source"
import { useCallback, useEffect, useState } from "react"
import { toast } from "sonner"
import { Check, ChevronDown, ChevronRight, CircleHelp, Copy, Loader2, Monitor, RefreshCw, Share, TerminalIcon } from "@/components/icons/lucide";
import { isDesktop, isTauri } from "@alook/shared"
import { useDownloadEnvironment } from "@/hooks/use-download-environment"
import { useHydratedClient } from "@/hooks/use-hydrated-client"
import { useIsMobile } from "@/hooks/use-mobile"
import { useTransientState } from "@/hooks/use-transient-state"
import {
  canNativeShareDesktopLink,
  DESKTOP_DOWNLOAD_SHARE_URL,
  isMobileMachinePairingContext,
  shareOrCopyDesktopDownloadLink,
} from "@/lib/community/machines/mobile-pairing"
import {
  DESKTOP_CONNECT_TIMEOUT_MS,
  useDesktopMachinePair,
  type DaemonRuntimeCapability,
} from "@/hooks/community/use-desktop-machine-pair"
import { CommunitySheet } from "@/components/community/shell/community-sheet"
import { ProviderLogo } from "@/components/brand/provider-logo"
import { Badge } from "@/components/ui/badge"
import { Button } from "@/components/ui/button"
import { IconButton } from "@/components/ui/icon-button"
import { Popover, PopoverContent, PopoverTitle, PopoverTrigger } from "@/components/ui/popover"
import { PromptCopyPreview } from "@/components/ui/prompt-copy-preview"
import { ScrollArea } from "@/components/ui/scroll-area"
import { StepNumber } from "@/components/ui/step-number"
import { Tabs, TabsContent, TabsList, TabsTrigger } from "@/components/ui/tabs"
import { toastApiError } from "@/lib/api/client"
import { webSdk } from "@/lib/alook-sdk"
import { copyTextToClipboard } from "@/lib/clipboard"
import { buildPairMachineAgentPrompt } from "@/lib/community/fix-prompt"
import { tid } from "@/lib/community/testids"
import { isLocalServiceEnvironment, WS_DO_PORT_DEFAULT } from "@/lib/utils"
import { createPreloadableLazy } from "@/lib/preloadable-lazy"
import { websocketUrl } from "@/lib/websocket-url"

const MachinePairMessageDiagram = createPreloadableLazy(
  () => import("./machine-pair-message-diagram").then((m) => m.MachinePairMessageDiagram),
  () => <div aria-hidden className="rounded-lg bg-muted/50 p-4"><div className="aspect-360/184" /></div>, { silent: true },
).Component

// Production daemons use their built-in endpoints. Local development appends
// the browser origin and local ws-do address so the command stays on the dev stack.
// Only ever called once `pendingTokenId` is set, which happens from a
// client-only effect — safe to touch `location` in the local branch.
const SEMVER_VERSION_RE = /^\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?$/

function resolveDaemonTag(daemonVersion?: string | null): string {
  const trimmed = daemonVersion?.trim()
  return trimmed && SEMVER_VERSION_RE.test(trimmed) ? trimmed : "latest"
}

export type PairCommandEndpoints = {
  wsPort?: number
  selfHosted?: boolean
}

export function buildPairCommand(
  machineKey: string,
  machineId?: string,
  daemonVersion?: string | null,
  endpoints?: PairCommandEndpoints,
): string {
  const isLocal = isLocalServiceEnvironment()
  const bin = `npx --yes @alook/daemon@${resolveDaemonTag(daemonVersion)} daemon`
  const action = machineId
    ? `reconnect --id ${machineId} --machine-key ${machineKey}`
    : `start --machine-key ${machineKey}`
  const command = `${bin} ${action}`
  if (!isLocal && !endpoints?.selfHosted) return command
  const { serverUrl, wsUrl } = pairEndpoints(isLocal, endpoints?.wsPort)
  return `${command} --server-url ${serverUrl} --ws-url ${wsUrl}`
}

function pairEndpoints(isLocal: boolean, wsPort?: number): { serverUrl: string; wsUrl: string } {
  const wsUrl = isLocal
    ? websocketUrl("community-daemon", { local: true, port: wsPort || WS_DO_PORT_DEFAULT })
    : websocketUrl("community-daemon", { local: false, origin: location.origin })
  return { serverUrl: location.origin, wsUrl }
}

export { DESKTOP_CONNECT_TIMEOUT_MS }

export type PairMachineSheetMode =
  | { kind: "pair" }
  | { kind: "reconnect"; machineId: string; hostname: string }

export function PairMachineSheet({
  open,
  onOpenChange,
  pendingTokenId,
  setPendingTokenId,
  connectedHostname,
  mode = { kind: "pair" },
  daemonVersion = null,
  onLimitReached,
}: {
  open: boolean
  onOpenChange: (open: boolean) => void
  pendingTokenId: string | null
  setPendingTokenId: (tokenId: string | null) => void
  connectedHostname: string | null
  mode?: PairMachineSheetMode
  daemonVersion?: string | null
  onLimitReached?: () => void
}) {
  const isReconnect = mode.kind === "reconnect"
  const origin = useCommunityMutationOrigin()
  const openKey = mode.kind === "reconnect" ? `reconnect:${mode.machineId}` : "pair"
  const source = useCommunityViewSource(`machine-pair:${openKey}`, open)
  const hydratedClient = useHydratedClient()
  const isMobileViewport = useIsMobile()
  const downloadEnvironment = useDownloadEnvironment(undefined, open)
  const desktopNative = isTauri() && isDesktop()
  const isMobilePairGate = !isReconnect && isMobileMachinePairingContext({
    hydrated: hydratedClient,
    isMobileViewport,
    downloadPlatform: downloadEnvironment.platform,
  })
  const [mobileComputerOpen, setMobileComputerOpen] = useState(false)
  const [shareFeedback, setShareFeedback] = useTransientState<"shared" | "copied">(2500, open)
  const canShareDesktopLink = hydratedClient && canNativeShareDesktopLink()
  const shouldGenerateToken = open && hydratedClient && (!isMobilePairGate || mobileComputerOpen)
  const generation = useMutation({
    gcTime: 0,
    mutationKey: ["community", "machine-pair", openKey],
    mutationFn: async ({ token, assert }: { token: ReturnType<typeof origin.begin>["token"]; assert: ReturnType<typeof source.capture> }) => {
      assert()
      const result = await origin.runWith(
        token,
        (options) => (
          mode.kind === "reconnect"
            ? webSdk.machines.reconnect(mode.machineId, options)
            : webSdk.machines.pair(options)
        ),
        { signal: assert.signal, assertActive: assert },
      )
      assert()
      return result
    },
  })
  const pairMeta: PairCommandEndpoints | undefined =
    generation.data?.wsPort !== undefined || generation.data?.selfHosted !== undefined
      ? { wsPort: generation.data.wsPort, selfHosted: generation.data.selfHosted }
      : undefined
  const generating = generation.isPending && generation.variables?.assert.signal === source.signal
  const generationError = generation.variables?.assert.signal === source.signal && generation.isError && !(generation.error instanceof DOMException && generation.error.name === "AbortError") ? "Couldn't generate a key — try again." : null
  const mutateGeneration = generation.mutateAsync
  const generate = useCallback(async () => {
    const assert = source.tryCapture()
    if (!assert) return
    try {
      const token = origin.begin().token
      assert()
      const result = await mutateGeneration({ token, assert })
      assert()
      setPendingTokenId(result.tokenId)
    } catch (error) {
      try { assert() } catch { return }
      if (error instanceof Error && error.message === "MACHINE_LIMIT_REACHED" && onLimitReached) { onLimitReached(); return }
      toastApiError(error, "Couldn't generate a key — try again.", assert)
    }
  }, [mutateGeneration, source, origin, setPendingTokenId, onLimitReached])
  const generatedForKey = useCreateAtom<{ key: string; signal: AbortSignal } | null>(null)
  useEffect(() => {
    if (!shouldGenerateToken) {
      generatedForKey.set(null)
      return
    }
    const previous = generatedForKey.get()
    if (previous?.key === openKey && previous.signal === source.signal) return
    if (!source.tryCapture()) return
    generatedForKey.set({ key: openKey, signal: source.signal })
    setPendingTokenId(null)
    void generate()
  }, [shouldGenerateToken, openKey, setPendingTokenId, source, generatedForKey, generate])
  const {
    runtimeCapability,
    checkingRuntime,
    connecting,
    started,
    connectTimedOut: connectTimedOutActive,
    launchError,
    connect: connectDesktop,
  } = useDesktopMachinePair({
    enabled: open && desktopNative,
    mutationKey: ["community", "machine-pair", openKey, "launch"],
    origin,
    source,
    machineId: mode.kind === "reconnect" ? mode.machineId : null,
    pendingTokenId,
    connectedHostname,
    successMessage: isReconnect ? "Reconnecting machine…" : "This computer is connecting",
    errorFallback: "Couldn't connect this computer automatically. Run the command below in a terminal instead.",
    toastErrorFallback: "Couldn't connect this computer automatically. Run the command below in a terminal instead.",
  })
  const command = pendingTokenId ? buildPairCommand(pendingTokenId, mode.kind === "reconnect" ? mode.machineId : undefined, daemonVersion, pairMeta) : ""
  const copyCommand = async () => {
    if (!command) return
    const assert = source.capture()
    assert()
    try { await copyTextToClipboard(command); assert(); toast.success("Command copied") }
    catch (error) { try { assert() } catch { return }; if (!(error instanceof DOMException && error.name === "AbortError")) toast.error("Copy failed") }
  }


  const [tabOverride, setTabOverride] = useState<"agent" | "manual" | null>(null)
  const [promptCopied, setPromptCopied] = useState(false)
  const defaultTab: "agent" | "manual" = desktopNative ? "manual" : "agent"
  const activeTab = tabOverride ?? defaultTab
  const agentPrompt = command ? buildPairMachineAgentPrompt(command, isReconnect) : ""

  const copyAgentPrompt = async () => {
    if (!agentPrompt) return
    const assert = source.capture()
    assert()
    try {
      await copyTextToClipboard(agentPrompt)
      assert()
      setPromptCopied(true)
      toast.success("Prompt copied")
    } catch {
      try { assert() } catch { return }
      toast.error("Copy failed")
    }
  }

  const handleShareDesktopLink = async () => {
    const assert = source.tryCapture()
    if (!assert) return
    const outcome = await shareOrCopyDesktopDownloadLink()
    try { assert() } catch { return }
    if (outcome === "shared") {
      setShareFeedback("shared")
      toast.success("Desktop link shared")
    } else if (outcome === "copied") {
      setShareFeedback("copied")
      toast.success("Desktop link copied")
    } else if (outcome === "failed") {
      toast.error("Couldn't copy link")
    }
  }

  return (
    <CommunitySheet
      open={open}
      onOpenChange={(nextOpen) => {
        if (!nextOpen) {
          setTabOverride(null)
          setPromptCopied(false)
          setMobileComputerOpen(false)
        }
        onOpenChange(nextOpen)
      }}
      title={isReconnect ? `Reconnect ${mode.hostname || "machine"}` : "Connect a machine"}
      description={isReconnect
        ? "Safely reconnect Alook on this machine."
        : isMobilePairGate && !mobileComputerOpen
          ? "Bots run on your computer. Chat with them here anytime."
          : "Link the computer where your bots run."}
      bodyClassName="flex flex-col gap-6"
      footer={(requestClose) => (
        <Button variant="secondary" onClick={requestClose}>
          Done
        </Button>
      )}
    >
      {isMobilePairGate && !mobileComputerOpen ? (
        <div data-testid={tid.machinePairMobileGuide} className="flex flex-col gap-5">
          <div className="flex flex-col gap-4 rounded-xl border border-border/70 bg-muted/25 p-4">
            <div className="flex items-start gap-3">
              <span
                aria-hidden="true"
                className="grid size-9 shrink-0 place-items-center rounded-lg border border-border/60 bg-background text-foreground"
              >
                <Monitor className="size-4" />
              </span>
              <div className="flex min-w-0 flex-1 flex-col gap-1">
                <h3 className="text-sm font-medium leading-snug text-foreground">
                  Set up Alook on your computer
                </h3>
                <p className="text-xs leading-relaxed text-muted-foreground">
                  Install Alook Desktop on macOS, Windows, or Linux to run local coding agents. Your phone stays synced for chatting and remote control.
                </p>
              </div>
            </div>
            <div className="flex items-center justify-between gap-2 rounded-lg border border-border/60 bg-background px-3 py-2 font-mono text-xs text-muted-foreground">
              <span className="truncate">{DESKTOP_DOWNLOAD_SHARE_URL.replace(/^https?:\/\//, "")}</span>
              <span className="shrink-0 text-xs text-muted-foreground/80">macOS · Win · Linux</span>
            </div>
            <Button
              type="button"
              data-testid={tid.machineMobileShareLink}
              className="h-11 w-full sm:h-9"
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
                  ? "Link shared"
                  : shareFeedback === "copied"
                    ? "Link copied"
                    : canShareDesktopLink
                      ? "Send link to computer"
                      : "Copy desktop link"}
              </span>
            </Button>
            {shareFeedback ? (
              <p role="status" className="text-center text-xs text-muted-foreground">
                Open the link on your computer to finish setup.
              </p>
            ) : null}
          </div>

          <div className="flex flex-col gap-2 border-t border-border/60 pt-4">
            <p className="text-xs text-muted-foreground">
              Already at your desk with a terminal or AI agent open?
            </p>
            <Button
              type="button"
              variant="outline"
              data-testid={tid.machinePairMobileExpand}
              className="h-11 w-full justify-between px-3 sm:h-9"
              onClick={() => setMobileComputerOpen(true)}
            >
              <span className="inline-flex items-center gap-2">
                <TerminalIcon aria-hidden="true" className="size-4 text-muted-foreground" />
                <span>I have a computer nearby</span>
              </span>
              <ChevronRight aria-hidden="true" className="size-4 text-muted-foreground" />
            </Button>
          </div>
        </div>
      ) : (
        <>
          {isMobilePairGate ? (
            <div className="flex items-center justify-between gap-2 rounded-lg border border-border/60 bg-muted/30 px-3 py-2 text-xs">
              <span className="text-muted-foreground">Run this on your computer to connect it.</span>
              <Button
                type="button"
                variant="ghost"
                size="sm"
                className="h-8 shrink-0 px-2 text-xs text-muted-foreground hover:text-foreground"
                onClick={() => setMobileComputerOpen(false)}
              >
                Desktop link
              </Button>
            </div>
          ) : null}
          <Tabs
            value={activeTab}
            onValueChange={(value) => {
              if (value === "agent" || value === "manual") setTabOverride(value)
            }}
            className="flex flex-col gap-6"
          >
        <TabsList aria-label="Machine connection method" className="w-fit">
          <TabsTrigger value="agent">With AI agent</TabsTrigger>
          <TabsTrigger value="manual">Manual setup</TabsTrigger>
        </TabsList>

        <TabsContent value="agent" className="flex flex-col gap-6">
          <section className="flex flex-col gap-3">
            <header className="flex flex-wrap items-center gap-x-2 gap-y-1">
              <Marker n={1} done={!(generating || !command)} />
              <h3 className="font-heading text-sm font-medium leading-tight tracking-tight text-foreground">
                Paste into your AI agent
              </h3>
              <MachinePairHelpPopover
                triggerLabel="Is this safe?"
                popoverTitle="Is this safe? What will it do?"
              />
            </header>
            <div className="flex flex-wrap items-center gap-x-1.5 gap-y-2">
              {([
                ["claude", "Claude Code"],
                ["agy", "Antigravity CLI"],
                ["codex", "Codex"],
                ["cursor", "Cursor"],
              ] as const).map(([provider, label]) => (
                <Badge key={provider} variant="outline" className="gap-1.5 font-normal">
                  <ProviderLogo provider={provider} className="size-3" />
                  {label}
                </Badge>
              ))}
              <span className="text-xs text-muted-foreground">+ any local agent</span>
            </div>
            {generationError ? (
              <div className="flex flex-col items-start gap-2 rounded-lg border border-destructive/25 bg-destructive/5 p-3">
                <p role="alert" className="text-sm text-destructive">
                  {generationError}
                </p>
                <Button
                  type="button"
                  variant="outline"
                  size="sm"
                  data-testid={tid.machinePairRetry}
                  onClick={() => void generate()}
                >
                  <RefreshCw className="size-4" />
                  Try again
                </Button>
              </div>
            ) : generating || !command ? (
              <div className="flex items-center gap-2 rounded-lg border bg-muted/30 p-3 text-sm text-muted-foreground">
                <Loader2 className="size-4 animate-spin" />
                Preparing your setup prompt…
              </div>
            ) : (
              <PromptCopyPreview
                value={agentPrompt}
                label="Prompt for your AI agent"
                copied={promptCopied}
                onCopy={copyAgentPrompt}
                onManualCopy={() => setPromptCopied(true)}
              />
            )}
          </section>
          <Step2
            ready={Boolean(command)}
            connectedHostname={connectedHostname}
            headingAs="h3"
          />
        </TabsContent>

        <TabsContent value="manual" className="flex flex-col gap-6">
          <PairMachineSteps
            command={command}
            generating={generating || !command}
            generationError={generationError}
            onRetry={() => void generate()}
            onCopy={copyCommand}
            desktopNative={desktopNative}
            checkingRuntime={checkingRuntime}
            runtimeCapability={runtimeCapability}
            launchError={launchError}
            connecting={connecting}
            started={started}
            connectTimedOut={connectTimedOutActive}
            onConnectDesktop={connectDesktop}
            connectedHostname={connectedHostname}
          />
        </TabsContent>
      </Tabs>
        </>
      )}
    </CommunitySheet>
  )
}

export function PairMachineSteps({
  command,
  generating,
  generationError = null,
  onRetry,
  onCopy,
  connectedHostname,
  step1MotionTarget,
  step2MotionTarget,
  step1ClassName,
  step2ClassName,
  headingAs = "h3",
  desktopNative = false,
  checkingRuntime = false,
  runtimeCapability = null,
  launchError = null,
  connecting = false,
  started = false,
  connectTimedOut = false,
  onConnectDesktop,
  concise = false,
}: {
  command: string
  generating: boolean
  generationError?: string | null
  onRetry?: () => void
  onCopy: () => void
  connectedHostname: string | null
  step1MotionTarget?: string
  step2MotionTarget?: string
  step1ClassName?: string
  step2ClassName?: string
  headingAs?: "h3" | "div"
  desktopNative?: boolean
  checkingRuntime?: boolean
  runtimeCapability?: DaemonRuntimeCapability | null
  launchError?: string | null
  connecting?: boolean
  started?: boolean
  connectTimedOut?: boolean
  onConnectDesktop?: () => void
  concise?: boolean
}) {
  return (
    <>
      <div data-motion-target={step1MotionTarget} className={step1ClassName}>
        <Step1
          command={command}
          generating={generating}
          generationError={generationError}
          onRetry={onRetry}
          onCopy={onCopy}
          headingAs={headingAs}
          desktopNative={desktopNative}
          checkingRuntime={checkingRuntime}
          runtimeCapability={runtimeCapability}
          launchError={launchError}
          connecting={connecting}
          started={started}
          connectTimedOut={connectTimedOut}
          onConnectDesktop={onConnectDesktop}
          concise={concise}
        />
      </div>
      <div data-motion-target={step2MotionTarget} className={step2ClassName}>
        <Step2
          ready={desktopNative && runtimeCapability?.available ? started : Boolean(command)}
          connectedHostname={connectedHostname}
          headingAs={headingAs}
        />
      </div>
    </>
  )
}

function MachinePairHelpPopover({
  triggerLabel = "Why do I need to run this command?",
  popoverTitle,
}: {
  triggerLabel?: string
  popoverTitle?: string
}) {
  const title = popoverTitle ?? triggerLabel
  return (
    <Popover>
      <PopoverTrigger
        openOnHover
        delay={150}
        data-testid={tid.machinePairHelp}
        render={<Button variant="ghost" size="sm" type="button" />}
        className="h-11 gap-1.5 px-2 text-xs text-muted-foreground hover:text-foreground sm:h-8"
      >
        <CircleHelp aria-hidden className="size-3.5 shrink-0" />
        {triggerLabel}
      </PopoverTrigger>
      <PopoverContent
        data-testid={tid.machinePairHelpContent}
        side="bottom"
        align="end"
        className="flex w-104 max-w-[calc(var(--app-safe-width)-2rem)] max-h-[calc(var(--app-overlay-safe-height)-2rem)] flex-col overflow-hidden p-0"
      >
        <ScrollArea
          className="flex min-h-0 flex-1 flex-col"
          viewportClassName="min-h-0 flex-1 overflow-x-hidden overflow-y-auto"
          contentClassName="flex flex-col gap-4 p-4 sm:p-6"
        >
          <div className="flex flex-col gap-2">
            <PopoverTitle className="text-lg leading-tight tracking-tight">{title}</PopoverTitle>
            <p className="text-sm leading-relaxed text-muted-foreground">Your AI agent runs on your computer. This command only lets your local agent send and receive Alook messages using your existing setup.</p>
          </div>
          <MachinePairMessageDiagram />
          <div className="flex flex-col gap-2">
            <h4 className="text-base font-semibold leading-tight">Your files stay on your computer</h4>
            <p className="text-sm leading-relaxed text-muted-foreground">Only chat messages pass through Alook — your files stay on your computer.</p>
          </div>
        </ScrollArea>
      </PopoverContent>
    </Popover>
  )
}

function Step1({
  command,
  generating,
  generationError,
  onRetry,
  onCopy,
  headingAs: Heading,
  desktopNative,
  checkingRuntime,
  runtimeCapability,
  launchError,
  connecting,
  started,
  connectTimedOut,
  onConnectDesktop,
  concise,
}: {
  command: string
  generating: boolean
  generationError: string | null
  onRetry?: () => void
  onCopy: () => void
  headingAs: "h3" | "div"
  desktopNative: boolean
  checkingRuntime: boolean
  runtimeCapability: DaemonRuntimeCapability | null
  launchError: string | null
  connecting: boolean
  started: boolean
  connectTimedOut: boolean
  onConnectDesktop?: () => void
  concise: boolean
}) {
  const [terminalHelpOpen, setTerminalHelpOpen] = useState(false)
  return (
    <section className="flex flex-col gap-3">
      <header className="flex flex-wrap items-center gap-x-2 gap-y-1">
        <Marker n={1} done={!generating} />
        <Heading className="font-heading text-sm font-medium leading-tight tracking-tight text-foreground">
          {concise ? "Run one command" : "Run in Terminal"}
        </Heading>
        <MachinePairHelpPopover
          triggerLabel={concise ? "Why do I need to run this command?" : "Why run this?"}
          popoverTitle="Why do I need to run this command?"
        />
      </header>
      <p className="text-sm text-muted-foreground">
        Paste it into{" "}
        <span className="inline-flex items-center gap-1 align-middle text-foreground">
          <TerminalIcon aria-hidden className="size-3.5" />
          Terminal.
        </span>{" "}
        Needs Node.js 22.12+ installed — or use the AI agent tab to set it up for you.
      </p>
      {generationError ? (
        <div className="flex flex-col items-start gap-2 rounded-lg border border-destructive/25 bg-destructive/5 p-3">
          <p role="alert" className="text-sm text-destructive">
            {generationError}
          </p>
          {onRetry ? (
            <Button
              type="button"
              variant="outline"
              size="sm"
              data-testid={tid.machinePairRetry}
              onClick={onRetry}
            >
              <RefreshCw className="size-4" />
              Try again
            </Button>
          ) : null}
        </div>
      ) : generating ? (
        <div className="flex items-center gap-2 rounded-lg border bg-muted/30 p-3 text-sm text-muted-foreground">
          <Loader2 className="size-4 animate-spin" />
          Preparing your command…
        </div>
      ) : (
        <>
          {desktopNative && (
            <div className="flex flex-col gap-2">
              {runtimeCapability?.available && (
                <Button
                  data-testid={tid.machinePairDesktopConnect}
                  onClick={onConnectDesktop}
                  disabled={connecting || (started && !connectTimedOut)}
                  className="w-full"
                >
                  {connecting && <Loader2 className="size-4 animate-spin" />}
                  {connecting
                    ? "Connecting…"
                    : connectTimedOut
                      ? "Retry connection"
                      : started
                        ? "Connecting…"
                        : "Connect this computer"}
                </Button>
              )}
              {(checkingRuntime || !runtimeCapability?.available || launchError || connectTimedOut) && (
                <p
                  data-testid={tid.machinePairRuntimeHint}
                  role={launchError || connectTimedOut || runtimeCapability?.reason ? "status" : undefined}
                  className="wrap-break-word text-sm text-muted-foreground"
                >
                  {launchError
                    ? `${launchError} The terminal command remains available below.`
                    : connectTimedOut
                      ? "Alook started on this computer, but hasn't connected yet. Retry or run the terminal command below."
                      : checkingRuntime
                        ? "Checking if Alook can connect this computer automatically…"
                        : runtimeCapability?.reason
                          ?? "Automatic setup isn't available on this computer. "
                            + "Run the terminal command below instead."}
                </p>
              )}
            </div>
          )}
          <div data-slot="command-block" className="flex min-w-0 items-center gap-2 rounded-lg border bg-muted/30 p-3 font-mono text-xs">
            <code data-testid={tid.machinePairCommand} title={command} className="min-w-0 flex-1 truncate leading-relaxed">
              {command}
            </code>
            <IconButton
              type="button"
              variant="ghost"
              size="icon-xs"
              data-testid={tid.machinePairCopy}
              onClick={onCopy}
              className="shrink-0 text-muted-foreground hover:text-foreground"
              tooltip="Copy command"
            >
              <Copy className="size-3.5" />
            </IconButton>
          </div>
          <div className="flex flex-col gap-1.5">
            <Button
              type="button"
              variant="ghost"
              size="sm"
              aria-expanded={terminalHelpOpen}
              onClick={() => setTerminalHelpOpen((open) => !open)}
              className="-ml-2 h-11 w-fit gap-1.5 px-2 text-xs text-muted-foreground hover:text-foreground sm:h-7"
            >
              <ChevronDown
                aria-hidden
                className={`size-3.5 shrink-0 transition-transform duration-150 motion-reduce:transition-none ${terminalHelpOpen ? "rotate-0" : "-rotate-90"}`}
              />
              How do I open Terminal?
            </Button>
            {terminalHelpOpen ? (
              <ul className="space-y-1 pl-4 list-disc text-xs leading-relaxed text-muted-foreground">
                <li><span className="font-medium text-foreground">macOS:</span> Press <kbd className="font-mono text-xs">⌘ + Space</kbd>, type <span className="font-mono text-xs">Terminal</span>, and press Return.</li>
                <li><span className="font-medium text-foreground">Windows:</span> Press the <kbd className="font-mono text-xs">Win</kbd> key, type <span className="font-mono text-xs">Terminal</span> or <span className="font-mono text-xs">PowerShell</span>, and press Enter.</li>
                <li><span className="font-medium text-foreground">Linux:</span> Press <kbd className="font-mono text-xs">Ctrl + Alt + T</kbd>.</li>
              </ul>
            ) : null}
          </div>
        </>
      )}
    </section>
  )
}

function Step2({
  ready,
  connectedHostname,
  headingAs: Heading,
}: {
  ready: boolean
  connectedHostname: string | null
  headingAs: "h3" | "div"
}) {
  if (connectedHostname) {
    return (
      <section data-testid={tid.machinePairStatus} className="flex flex-col gap-3">
        <header className="flex items-center gap-2">
          <Marker n={2} done />
          <Heading className="font-heading text-sm font-medium leading-tight tracking-tight text-foreground">
            Connected
          </Heading>
        </header>
        <div className="flex flex-col gap-1 text-sm">
          <span className="flex items-center gap-2">
            <span className="text-base font-medium text-foreground">{connectedHostname}</span>
            <PresenceStatus online label="Online" />
          </span>
          <span className="text-muted-foreground">is ready for your bot friends.</span>
        </div>
      </section>
    )
  }
  return (
    <section data-testid={tid.machinePairStatus} className="flex flex-col gap-3">
      <header className="flex items-center gap-2">
        <Marker n={2} muted={!ready} spinning={ready} />
        <Heading
          className={[
            "font-heading text-sm font-medium leading-tight tracking-[-0.015em]",
            ready ? "text-foreground" : "text-muted-foreground",
          ].join(" ")}
        >
          Waiting for your computer to connect…
        </Heading>
      </header>
    </section>
  )
}

function Marker({
  n,
  muted,
  done,
  spinning,
}: {
  n: number
  muted?: boolean
  done?: boolean
  spinning?: boolean
}) {
  return (
    <StepNumber
      step={n}
      state={done ? "done" : muted ? "pending" : "active"}
      spinning={spinning}
    />
  )
}
