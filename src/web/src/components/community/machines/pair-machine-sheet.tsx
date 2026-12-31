"use client"

import * as msg from "#paraglide/messages"
import { common_action_done } from "#paraglide/messages/common_action_done"
import { common_or } from "#paraglide/messages/common_or"
import { common_status_online } from "#paraglide/messages/common_status_online"
import { community_bots_trigger_connected } from "#paraglide/messages/community_bots_trigger_connected"
import {
  community_machines_mobile_computer_nearby,
} from "#paraglide/messages/community_machines_mobile_computer_nearby"
import {
  community_machines_pair_agent_step_title,
} from "#paraglide/messages/community_machines_pair_agent_step_title"
import {
  community_machines_pair_any_local_agent,
} from "#paraglide/messages/community_machines_pair_any_local_agent"
import {
  community_machines_pair_auto_connect_desc,
} from "#paraglide/messages/community_machines_pair_auto_connect_desc"
import {
  community_machines_pair_connected_ready,
} from "#paraglide/messages/community_machines_pair_connected_ready"
import { community_machines_pair_help_intro } from "#paraglide/messages/community_machines_pair_help_intro"
import {
  community_machines_pair_help_privacy_desc,
} from "#paraglide/messages/community_machines_pair_help_privacy_desc"
import {
  community_machines_pair_help_privacy_title,
} from "#paraglide/messages/community_machines_pair_help_privacy_title"
import { community_machines_pair_method_aria } from "#paraglide/messages/community_machines_pair_method_aria"
import {
  community_machines_pair_mobile_install_desc,
} from "#paraglide/messages/community_machines_pair_mobile_install_desc"
import {
  community_machines_pair_node_requirement,
} from "#paraglide/messages/community_machines_pair_node_requirement"
import { community_machines_pair_paste_into } from "#paraglide/messages/community_machines_pair_paste_into"
import { community_machines_pair_platforms } from "#paraglide/messages/community_machines_pair_platforms"
import {
  community_machines_pair_preparing_command,
} from "#paraglide/messages/community_machines_pair_preparing_command"
import {
  community_machines_pair_preparing_prompt,
} from "#paraglide/messages/community_machines_pair_preparing_prompt"
import { community_machines_pair_prompt_label } from "#paraglide/messages/community_machines_pair_prompt_label"
import { community_machines_pair_tab_agent } from "#paraglide/messages/community_machines_pair_tab_agent"
import { community_machines_pair_tab_manual } from "#paraglide/messages/community_machines_pair_tab_manual"
import { community_machines_pair_terminal_app } from "#paraglide/messages/community_machines_pair_terminal_app"
import { community_machines_pair_terminal_dot } from "#paraglide/messages/community_machines_pair_terminal_dot"
import {
  community_machines_pair_terminal_enter_suffix,
} from "#paraglide/messages/community_machines_pair_terminal_enter_suffix"
import {
  community_machines_pair_terminal_help_trigger,
} from "#paraglide/messages/community_machines_pair_terminal_help_trigger"
import {
  community_machines_pair_terminal_key_type,
} from "#paraglide/messages/community_machines_pair_terminal_key_type"
import { download_platform_linux } from "#paraglide/messages/download_platform_linux"
import { download_platform_macos } from "#paraglide/messages/download_platform_macos"
import {
  community_machines_pair_terminal_powershell_app,
} from "#paraglide/messages/community_machines_pair_terminal_powershell_app"
import { community_machines_pair_terminal_press } from "#paraglide/messages/community_machines_pair_terminal_press"
import {
  community_machines_pair_terminal_press_the,
} from "#paraglide/messages/community_machines_pair_terminal_press_the"
import {
  community_machines_pair_terminal_return_suffix,
} from "#paraglide/messages/community_machines_pair_terminal_return_suffix"
import {
  community_machines_pair_terminal_type_comma,
} from "#paraglide/messages/community_machines_pair_terminal_type_comma"
import { download_platform_windows } from "#paraglide/messages/download_platform_windows"
import { PresenceStatus } from "../presence-status"
import { useCreateAtom } from "@tanstack/react-store";
import { useMutation } from "@tanstack/react-query"
import { useCommunityMutationOrigin } from "@/hooks/community/community-origin"
import { useCommunityViewSource } from "@/hooks/community/use-community-view-source"
import { useCallback, useEffect, useState } from "react"
import { toast } from "sonner"
import {
  Check,
  ChevronDown,
  ChevronRight,
  CircleHelp,
  Copy,
  RefreshCw,
  Share,
  TerminalIcon,
} from "@/components/icons/lucide"
import { isDesktop, isTauri } from "@alook/shared"
import { useDownloadEnvironment } from "@/hooks/use-download-environment"
import { useHydratedClient } from "@/hooks/use-hydrated-client"
import { useIsMobile } from "@/hooks/use-mobile"
import { useTransientState } from "@/hooks/use-transient-state"
import {
  canNativeShareDesktopLink,
  isMobileMachinePairingContext,
  shareOrCopyDesktopDownloadLink,
  trackMobilePairingAction,
} from "@/lib/community/machines/mobile-pairing"
import {
  DESKTOP_CONNECT_TIMEOUT_MS,
  useDesktopMachinePair,
  type DaemonRuntimeCapability,
} from "@/hooks/community/use-desktop-machine-pair"
import { CommunitySheet } from "@/components/community/shell/community-sheet"
import { ProviderLogo } from "@/components/brand/provider-logo"
import { Badge } from "@/components/ui/badge"
import { Alert } from "@/components/ui/alert"
import { Button } from "@/components/ui/button"
import { IconButton } from "@/components/ui/icon-button"
import { Popover, PopoverContent, PopoverTitle, PopoverTrigger } from "@/components/ui/popover"
import { PromptCopyPreview } from "@/components/ui/prompt-copy-preview"
import { ScrollArea } from "@/components/ui/scroll-area"
import { Skeleton } from "@/components/ui/skeleton"
import { SkeletonGroup } from "@/components/ui/skeleton-group"
import { StepNumber } from "@/components/ui/step-number"
import { Tabs, TabsContent, TabsList, TabsTrigger } from "@/components/ui/tabs"
import { getErrorMessage } from "@/lib/api/client"
import { isApiErrorCode } from "@/lib/errors"
import { webSdk } from "@/lib/alook-sdk"
import { copyTextToClipboard } from "@/lib/clipboard"
import { buildPairMachineAgentPrompt } from "@/lib/community/fix-prompt"
import { tid } from "@/lib/community/testids"
import { OWNER_ED25519_PUBKEY_RE } from "@alook/shared/owner-auth"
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
  ownerPubKey?: string | null
  ownerHandle?: string | null
}

const SAFE_OWNER_HANDLE_RE = /^[A-Za-z0-9._-]+#[0-9]{4,}$/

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
  let command = `${bin} ${action}`
  if (isLocal || endpoints?.selfHosted) {
    const { serverUrl, wsUrl } = pairEndpoints(isLocal, endpoints?.wsPort)
    command = `${command} --server-url ${serverUrl} --ws-url ${wsUrl}`
  }
  const ownerPubKey = !machineId && typeof endpoints?.ownerPubKey === "string"
    ? endpoints.ownerPubKey.trim()
    : ""
  if (OWNER_ED25519_PUBKEY_RE.test(ownerPubKey)) {
    command = `${command} --owner-pubkey ${ownerPubKey}`
    const cleanHandle = typeof endpoints?.ownerHandle === "string"
      ? endpoints.ownerHandle.trim().replace(/^@+/, "")
      : ""
    if (SAFE_OWNER_HANDLE_RE.test(cleanHandle)) {
      command = `${command} --owner-handle ${cleanHandle}`
    }
  }
  return command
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
  const generationError =
    generation.variables?.assert.signal === source.signal
    && generation.isError
    && !(generation.error instanceof DOMException && generation.error.name === "AbortError")
      ? getErrorMessage(generation.error, "Couldn't generate a key.")
      : null
  const mutateGeneration = generation.mutateAsync
  const generate = useCallback(async () => {
    const assert = source.tryCapture()
    if (!assert) return
    setPendingTokenId(null)
    try {
      const token = origin.begin().token
      assert()
      const result = await mutateGeneration({ token, assert })
      assert()
      setPendingTokenId(result.tokenId)
    } catch (error) {
      try { assert() } catch { return }
      if (isApiErrorCode(error, "MACHINE_LIMIT_REACHED") && onLimitReached) {
        onLimitReached()
      }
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
    void generate()
  }, [shouldGenerateToken, openKey, source, generatedForKey, generate])
  const {
    runtimeCapability,
    ownerPubKey,
    ownerHandle,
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
  })
  const pairCommandOptions: PairCommandEndpoints | undefined =
    pairMeta || ownerPubKey
      ? { ...pairMeta, ...(ownerPubKey ? { ownerPubKey } : {}), ...(ownerHandle ? { ownerHandle } : {}) }
      : undefined
  const command = pendingTokenId
    ? buildPairCommand(
        pendingTokenId,
        mode.kind === "reconnect" ? mode.machineId : undefined,
        daemonVersion,
        pairCommandOptions,
      )
    : ""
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
      trackMobilePairingAction("pair_sheet", "desktop_link_share")
      setShareFeedback("shared")
      toast.success("Desktop link shared")
    } else if (outcome === "copied") {
      trackMobilePairingAction("pair_sheet", "desktop_link_copy")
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
      title={isReconnect
        ? mode.hostname
          ? msg.community_machines_pair_reconnect_named({ hostname: mode.hostname })
          : msg.community_bots_privacy_reconnect_machine()
        : msg.community_bots_connect_machine()}
      description={isReconnect
        ? msg.community_machines_pair_reconnect_desc()
        : isMobilePairGate && !mobileComputerOpen
          ? msg.community_machines_run_bots_tagline()
          : msg.community_machines_pair_link_desc()}
      bodyClassName="flex flex-col gap-6"
      footer={(requestClose) => (
        <Button variant="secondary" onClick={requestClose}>
          {common_action_done()}
        </Button>
      )}
    >
      {isMobilePairGate && !mobileComputerOpen ? (
        <div data-testid={tid.machinePairMobileGuide} className="flex flex-col gap-4">
          <div className="flex flex-col gap-2.5">
            <p className="text-sm text-muted-foreground">
              {community_machines_pair_mobile_install_desc()}
            </p>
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
                  ? msg.community_machines_link_shared()
                  : shareFeedback === "copied"
                    ? msg.tools_shell_link_copied()
                    : canShareDesktopLink
                      ? msg.community_machines_pair_share_desktop_link()
                      : msg.community_machines_copy_desktop_link()}
              </span>
            </Button>
            <p className="text-center text-xs text-muted-foreground">
              {community_machines_pair_platforms()}
            </p>
          </div>

          <Button
            type="button"
            variant="outline"
            data-testid={tid.machinePairMobileExpand}
            className="h-11 w-full justify-between px-3 sm:h-9"
            onClick={() => {
              trackMobilePairingAction("pair_sheet", "computer_nearby")
              setMobileComputerOpen(true)
            }}
          >
            <span className="inline-flex items-center gap-2">
              <TerminalIcon aria-hidden="true" className="size-4 text-muted-foreground" />
              <span>{community_machines_mobile_computer_nearby()}</span>
            </span>
            <ChevronRight aria-hidden="true" className="size-4 text-muted-foreground" />
          </Button>
        </div>
      ) : (
        <Tabs
          value={activeTab}
          onValueChange={(value) => {
            if (value === "agent" || value === "manual") setTabOverride(value)
          }}
          className="flex flex-col gap-6"
        >
        <TabsList aria-label={community_machines_pair_method_aria()} className="w-fit">
          <TabsTrigger value="agent">{community_machines_pair_tab_agent()}</TabsTrigger>
          <TabsTrigger value="manual">{community_machines_pair_tab_manual()}</TabsTrigger>
        </TabsList>

        <TabsContent value="agent" className="flex flex-col gap-6">
          <section className="flex flex-col gap-3">
            <header className="flex flex-wrap items-center gap-x-2 gap-y-1">
              <Marker n={1} done={!generating && !generationError && Boolean(command)} />
              <h3 className="font-heading text-sm font-medium leading-tight tracking-tight text-foreground">
                {community_machines_pair_agent_step_title()}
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
              <span className="text-xs text-muted-foreground">
                {community_machines_pair_any_local_agent()}
              </span>
            </div>
            {generationError ? (
              <GenerationErrorBanner
                message={generationError}
                onRetry={() => void generate()}
              />
            ) : generating || !command ? (
              <SkeletonGroup
                role="status"
                aria-busy="true"
                aria-label={community_machines_pair_preparing_prompt()}
                data-slot="pair-prompt-skeleton"
                className="flex flex-col gap-2.5 rounded-lg border bg-muted/30 p-3"
              >
                <span className="sr-only">{community_machines_pair_preparing_prompt()}</span>
                <div className="flex items-center justify-between gap-2">
                  <Skeleton className="h-4 w-36" />
                  <Skeleton className="h-7 w-16 rounded-md" />
                </div>
                <Skeleton className="h-3.5 w-full" />
                <Skeleton className="h-3.5 w-4/5" />
                <Skeleton className="h-3.5 w-2/3" />
              </SkeletonGroup>
            ) : (
              <PromptCopyPreview
                value={agentPrompt}
                label={community_machines_pair_prompt_label()}
                copied={promptCopied}
                onCopy={copyAgentPrompt}
                onManualCopy={() => setPromptCopied(true)}
              />
            )}
          </section>
          <Step2
            ready={Boolean(command) && !generationError}
            blocked={Boolean(generationError)}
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
  const step2Ready =
    !generationError
    && (desktopNative && runtimeCapability?.available ? started : Boolean(command))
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
          ready={step2Ready}
          blocked={Boolean(generationError)}
          connectedHostname={connectedHostname}
          headingAs={headingAs}
        />
      </div>
    </>
  )
}

function GenerationErrorBanner({
  message,
  onRetry,
}: {
  message: string
  onRetry?: () => void
}) {
  return (
    <Alert
      variant="error"
      action={onRetry ? (
        <Button
          type="button"
          variant="outline"
          size="sm"
          data-testid={tid.machinePairRetry}
          onClick={onRetry}
          className="shrink-0"
        >
          <RefreshCw aria-hidden className="size-3.5" />
          <span>{msg.common_action_try_again()}</span>
        </Button>
      ) : undefined}
    >
      {message}
    </Alert>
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
            <p className="text-sm leading-relaxed text-muted-foreground">
              {community_machines_pair_help_intro()}
            </p>
          </div>
          <MachinePairMessageDiagram />
          <div className="flex flex-col gap-2">
            <h4 className="text-base font-semibold leading-tight">
              {community_machines_pair_help_privacy_title()}
            </h4>
            <p className="text-sm leading-relaxed text-muted-foreground">
              {community_machines_pair_help_privacy_desc()}
            </p>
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
  const showDesktopAutoConnect = desktopNative && Boolean(runtimeCapability?.available)
  return (
    <section className="flex flex-col gap-3">
      <header className="flex flex-wrap items-center gap-x-2 gap-y-1">
        <Marker n={1} done={!generating && !generationError && Boolean(command)} />
        <Heading className="font-heading text-sm font-medium leading-tight tracking-tight text-foreground">
          {showDesktopAutoConnect
            ? msg.community_machines_pair_connect_this_computer()
            : concise
              ? msg.community_machines_pair_run_one_command()
              : msg.community_machines_pair_run_in_terminal()}
        </Heading>
        <MachinePairHelpPopover
          triggerLabel={concise ? "Why do I need to run this command?" : "Why run this?"}
          popoverTitle="Why do I need to run this command?"
        />
      </header>
      {showDesktopAutoConnect ? (
        <p className="text-sm text-muted-foreground">
          {community_machines_pair_auto_connect_desc()}
        </p>
      ) : (
        <p className="text-sm text-muted-foreground">
          {community_machines_pair_paste_into()}{" "}
          <span className="inline-flex items-center gap-1 align-middle text-foreground">
            <TerminalIcon aria-hidden className="size-3.5" />
            {community_machines_pair_terminal_dot()}
          </span>{" "}
          {community_machines_pair_node_requirement()}
        </p>
      )}
      {generationError ? (
        <GenerationErrorBanner
          message={generationError}
          onRetry={onRetry}
        />
      ) : generating ? (
        <SkeletonGroup
          role="status"
          aria-busy="true"
          aria-label={community_machines_pair_preparing_command()}
          data-slot="pair-command-skeleton"
          className="flex items-center gap-2 rounded-lg border bg-muted/30 p-3"
        >
          <span className="sr-only">{community_machines_pair_preparing_command()}</span>
          <Skeleton className="h-4 flex-1" />
          <Skeleton className="size-6 shrink-0 rounded-md" />
        </SkeletonGroup>
      ) : (
        <>
          {desktopNative && (
            <div className="flex flex-col gap-2">
              {runtimeCapability?.available && (
                <Button
                  data-testid={tid.machinePairDesktopConnect}
                  onClick={onConnectDesktop}
                  loading={connecting}
                  loadingText={msg.community_machines_state_connecting()}
                  disabled={started && !connectTimedOut}
                  className="w-full"
                >
                  <span>
                    {connectTimedOut
                      ? msg.community_machines_pair_retry_connection()
                      : started
                        ? msg.community_machines_state_connecting()
                        : msg.community_machines_pair_connect_this_computer()}
                  </span>
                </Button>
              )}
              {(checkingRuntime || !runtimeCapability?.available || launchError || connectTimedOut) && (
                <p
                  data-testid={tid.machinePairRuntimeHint}
                  role={launchError ? "alert" : connectTimedOut || runtimeCapability?.reason ? "status" : undefined}
                  className="wrap-break-word text-sm text-muted-foreground"
                >
                  {launchError
                    ? msg.community_machines_pair_launch_error_fallback({ error: launchError })
                    : connectTimedOut
                      ? msg.community_machines_pair_connect_timed_out()
                      : checkingRuntime
                        ? msg.community_machines_pair_checking_auto()
                        : runtimeCapability?.reason
                          ?? msg.community_machines_pair_auto_unavailable()}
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
              tooltip={msg.community_machines_pair_copy_command_tooltip()}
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
              {community_machines_pair_terminal_help_trigger()}
            </Button>
            {terminalHelpOpen ? (
              <ul className="space-y-1 pl-4 list-disc text-xs leading-relaxed text-muted-foreground">
                <li>
                  <span className="font-medium text-foreground">
                    {`${download_platform_macos()}:`}
                  </span>{" "}
                  {community_machines_pair_terminal_press()}{" "}
                  <kbd className="font-mono text-xs">⌘ + Space</kbd>
                  {community_machines_pair_terminal_type_comma()}{" "}
                  <span className="font-mono text-xs">{community_machines_pair_terminal_app()}</span>
                  {community_machines_pair_terminal_return_suffix()}
                </li>
                <li>
                  <span className="font-medium text-foreground">
                    {`${download_platform_windows()}:`}
                  </span>{" "}
                  {community_machines_pair_terminal_press_the()}{" "}
                  <kbd className="font-mono text-xs">Win</kbd>{" "}
                  {community_machines_pair_terminal_key_type()}{" "}
                  <span className="font-mono text-xs">{community_machines_pair_terminal_app()}</span>{" "}
                  {common_or()}{" "}
                  <span className="font-mono text-xs">
                    {community_machines_pair_terminal_powershell_app()}
                  </span>
                  {community_machines_pair_terminal_enter_suffix()}
                </li>
                <li>
                  <span className="font-medium text-foreground">
                    {`${download_platform_linux()}:`}
                  </span>{" "}
                  {community_machines_pair_terminal_press()}{" "}
                  <kbd className="font-mono text-xs">Ctrl + Alt + T</kbd>.
                </li>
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
  blocked = false,
  connectedHostname,
  headingAs: Heading,
}: {
  ready: boolean
  blocked?: boolean
  connectedHostname: string | null
  headingAs: "h3" | "div"
}) {
  if (connectedHostname) {
    return (
      <section data-testid={tid.machinePairStatus} className="flex flex-col gap-3">
        <header className="flex items-center gap-2">
          <Marker n={2} done />
          <Heading className="font-heading text-sm font-medium leading-tight tracking-tight text-foreground">
            {community_bots_trigger_connected()}
          </Heading>
        </header>
        <div className="flex flex-col gap-1 text-sm">
          <span className="flex items-center gap-2">
            <span className="text-base font-medium text-foreground">{connectedHostname}</span>
            <PresenceStatus online label={common_status_online()} />
          </span>
          <span className="text-muted-foreground">{community_machines_pair_connected_ready()}</span>
        </div>
      </section>
    )
  }
  const waiting = ready && !blocked
  return (
    <section data-testid={tid.machinePairStatus} className="flex flex-col gap-3">
      <header className="flex items-center gap-2">
        <Marker n={2} muted={!waiting} spinning={waiting} />
        <Heading
          className={[
            "font-heading text-sm font-medium leading-tight tracking-[-0.015em]",
            waiting ? "text-foreground" : "text-muted-foreground",
          ].join(" ")}
        >
          <span>
            {blocked
              ? msg.community_machines_pair_connect_your_computer()
              : msg.community_machines_pair_waiting_for_computer()}
          </span>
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
