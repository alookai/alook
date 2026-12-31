"use client"

import * as m from "#paraglide/messages"
import { useCallback, useId, useState } from "react"
import { isDesktop, isTauri } from "@alook/shared"
import { common_action_back } from "#paraglide/messages/common_action_back"
import {
  community_machines_pair_copy_command_tooltip,
} from "#paraglide/messages/community_machines_pair_copy_command_tooltip"
import { common_action_try_again } from "#paraglide/messages/common_action_try_again"
import { common_state_copied } from "#paraglide/messages/common_state_copied"
import { community_bots_tasks_close_tooltip } from "#paraglide/messages/community_bots_tasks_close_tooltip"
import { community_machines_install_agent_aria } from "#paraglide/messages/community_machines_install_agent_aria"
import {
  community_onboarding_no_agents_detected_failed_many,
} from "#paraglide/messages/community_onboarding_no_agents_detected_failed_many"
import {
  community_onboarding_no_agents_detected_failed_one,
} from "#paraglide/messages/community_onboarding_no_agents_detected_failed_one"
import {
  community_onboarding_no_agents_refresh,
} from "#paraglide/messages/community_onboarding_no_agents_refresh"
import {
  community_onboarding_no_agents_refresh_none,
} from "#paraglide/messages/community_onboarding_no_agents_refresh_none"
import {
  community_onboarding_no_agents_refreshing,
} from "#paraglide/messages/community_onboarding_no_agents_refreshing"
import {
  community_onboarding_no_agents_troubleshoot_refresh,
} from "#paraglide/messages/community_onboarding_no_agents_troubleshoot_refresh"
import {
  community_onboarding_no_agents_troubleshoot_reopen,
} from "#paraglide/messages/community_onboarding_no_agents_troubleshoot_reopen"
import {
  community_shell_onboarding_already_installed,
} from "#paraglide/messages/community_shell_onboarding_already_installed"
import { community_shell_onboarding_docs } from "#paraglide/messages/community_shell_onboarding_docs"
import { community_shell_onboarding_error_title } from "#paraglide/messages/community_shell_onboarding_error_title"
import { community_shell_onboarding_pick_agent } from "#paraglide/messages/community_shell_onboarding_pick_agent"
import {
  community_shell_onboarding_pick_install_desc,
} from "#paraglide/messages/community_shell_onboarding_pick_install_desc"
import {
  community_shell_onboarding_pick_start_desc,
} from "#paraglide/messages/community_shell_onboarding_pick_start_desc"
import { community_shell_onboarding_setting_up } from "#paraglide/messages/community_shell_onboarding_setting_up"
import {
  community_shell_onboarding_setting_up_desc,
} from "#paraglide/messages/community_shell_onboarding_setting_up_desc"
import { community_shell_onboarding_skip } from "#paraglide/messages/community_shell_onboarding_skip"
import { community_shell_onboarding_terminal_hint } from "#paraglide/messages/community_shell_onboarding_terminal_hint"
import {
  community_shell_onboarding_troubleshoot_signin,
} from "#paraglide/messages/community_shell_onboarding_troubleshoot_signin"
import {
  community_shell_onboarding_troubleshoot_terminal,
} from "#paraglide/messages/community_shell_onboarding_troubleshoot_terminal"
import { community_shell_setup_progress_aria } from "#paraglide/messages/community_shell_setup_progress_aria"
import { tools_shell_copied_sr } from "#paraglide/messages/tools_shell_copied_sr"
import { toast } from "sonner"
import { ArrowLeft, ArrowUpRight, Check, ChevronDown, Copy, Loader2, RefreshCw } from "@/components/icons/lucide"
import { AlookLoading } from "@/components/brand/alook-loading/alook-loading"
import { AlookLogoMark } from "@/components/brand/alook-logo-mark"
import { ProviderLogo } from "@/components/brand/provider-logo"
import { handleMessageExternalLinkClick } from "@/components/community/messages/markdown/message-external-link"
import { Button } from "@/components/ui/button"
import { IconButton } from "@/components/ui/icon-button"
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogHeader,
  DialogTitle,
} from "@/components/ui/dialog"
import {
  Field,
  FieldContent,
  FieldLabel,
  FieldSet,
  FieldTitle,
} from "@/components/ui/field"
import { RadioGroup, RadioGroupItem } from "@/components/ui/radio-group"
import {
  DESKTOP_ONBOARDING_DIALOG_MARKER,
  useDesktopOnboarding,
} from "@/hooks/community/use-desktop-onboarding"
import { useDownloadEnvironment } from "@/hooks/use-download-environment"
import { useHydratedClient } from "@/hooks/use-hydrated-client"
import { useTransientState } from "@/hooks/use-transient-state"
import { copyTextToClipboard } from "@/lib/clipboard"
import { useOptionalCommunityDbRegistry } from "@/lib/community-db/projections"
import {
  extractFailedDetectedDesktopAgents,
  isDesktopOnboardingCompleted,
  trackDesktopOnboardingEvent,
  useDesktopOnboardingCompleted,
  type DesktopOnboardingAgent,
  type DesktopOnboardingConnectStage,
  type DesktopOnboardingViewState,
} from "@/lib/community/desktop-onboarding"
import {
  firstOnlineMachineWithoutHealthyRuntime,
  hasHealthyRuntime,
  type MachineSummary,
} from "@/lib/community/bots/machines"
import {
  isLocalBridgeReprobeUnsupported,
  reprobeLocalBridgeRuntimes,
} from "@/lib/community/notifications/desktop-local-bridge"
import {
  DESKTOP_AGENT_INSTALL_GUIDES,
  getDesktopAgentInstallCommand,
  resolveDesktopInstallPlatform,
  type DesktopAgentInstallGuide,
  type DesktopOnboardingInstallPlatform,
} from "@/lib/community/desktop-onboarding-agents"
import { tid } from "@/lib/community/testids"
import { cn } from "@/lib/utils"
import { useCommunityPreviewNavigation } from "./community-preview-navigation"

const CONNECT_STAGE_COPY: Record<DesktopOnboardingConnectStage, (() => string) | null> = {
  initial: null,
  calm: () => m.community_onboarding_desktop_stage_calm(),
  patient: () => m.community_onboarding_desktop_stage_patient(),
  "skip-ready": () => m.community_onboarding_desktop_stage_skip_ready(),
}

function DesktopOnboardingEmblem() {
  return (
    <div
      data-slot="desktop-onboarding-emblem"
      className="grid size-16 place-items-center rounded-2xl p-2"
      style={{
        background: "var(--surface-recessed)",
        boxShadow: "var(--surface-recessed-shadow)",
      }}
    >
      <AlookLogoMark className="size-12" />
    </div>
  )
}

export function DesktopOnboardingDialog({
  open,
  state,
  platform,
  initialAgentId = null,
  dismissLabel,
  onPickAgent,
  onRefresh,
  onRetry,
  onSkip,
  onOpenChangeComplete,
}: {
  open: boolean
  state: DesktopOnboardingViewState
  platform?: DesktopOnboardingInstallPlatform
  initialAgentId?: DesktopAgentInstallGuide["id"] | null
  dismissLabel?: string
  onPickAgent?: (agent: DesktopOnboardingAgent) => void
  onRefresh?: () => void
  onRetry?: () => void
  onSkip?: () => void
  onOpenChangeComplete?: (open: boolean) => void
}) {
  const id = useId()
  const isConnecting = state.kind === "connecting"
  const isNoAgents = state.kind === "no-agents"
  const downloadEnvironment = useDownloadEnvironment(undefined, open && isNoAgents && !platform)
  const installPlatform = platform ?? resolveDesktopInstallPlatform(downloadEnvironment.platform)
  const noAgentsScope = `${open}:${state.kind}:${initialAgentId ?? ""}`
  const [prevNoAgentsScope, setPrevNoAgentsScope] = useState(noAgentsScope)
  const [installAgentId, setInstallAgentId] = useState<DesktopAgentInstallGuide["id"] | null>(
    () => (open && isNoAgents ? initialAgentId : null),
  )
  const [troubleshootOpen, setTroubleshootOpen] = useState(false)
  const [mutedFeedbackStep, setMutedFeedbackStep] = useState<string | null>(null)
  const [copiedAgentId, setCopiedAgentId] = useTransientState<string>(
    2000,
    `${noAgentsScope}:${installAgentId ?? ""}`,
  )
  if (prevNoAgentsScope !== noAgentsScope) {
    setPrevNoAgentsScope(noAgentsScope)
    setInstallAgentId(open && isNoAgents ? initialAgentId : null)
    setTroubleshootOpen(false)
    setMutedFeedbackStep(null)
    setCopiedAgentId(null)
  }
  const installStepKey = `${noAgentsScope}:${installAgentId ?? ""}`
  const detectedFailedAgents = isNoAgents ? (state.detectedFailedAgents ?? []) : []
  const detectedFailedNotice =
    detectedFailedAgents.length === 1
      ? community_onboarding_no_agents_detected_failed_one({
          agent: detectedFailedAgents[0]!,
        })
      : detectedFailedAgents.length > 1
        ? community_onboarding_no_agents_detected_failed_many({
            agents: detectedFailedAgents.join(", "),
          })
        : null
  const showRefreshNone =
    isNoAgents
    && state.refreshFeedback === "none-found"
    && !state.refreshing
    && mutedFeedbackStep !== installStepKey
  const selectedInstallGuide = isNoAgents && installAgentId
    ? DESKTOP_AGENT_INSTALL_GUIDES.find((guide) => guide.id === installAgentId) ?? null
    : null
  const selectedInstallCommand = selectedInstallGuide
    ? getDesktopAgentInstallCommand(selectedInstallGuide, installPlatform)
    : ""
  const selectedInstallCopied = Boolean(
    selectedInstallGuide && copiedAgentId === selectedInstallGuide.id,
  )
  const connectStage: DesktopOnboardingConnectStage = isConnecting
    ? (state.stage ?? "initial")
    : "initial"
  const connectProgress = isConnecting
    ? Math.min(1, Math.max(0, state.progress ?? 0.22))
    : 0
  const connectProgressPercent = Math.round(connectProgress * 100)
  const connectReassurance = CONNECT_STAGE_COPY[connectStage]?.() ?? null
  const isSkipReady = isConnecting && connectStage === "skip-ready"
  const dismissible = isNoAgents || state.kind === "error" || isSkipReady
  const isPicking = state.kind === "pick-agent"
  const isStarting = isPicking && Boolean(state.startingAgentId)

  const handleCopyInstallCommand = async (agentId: string, command: string) => {
    try {
      await copyTextToClipboard(command)
      trackDesktopOnboardingEvent({
        stage: "no_agents_copy",
        target: agentId,
        outcome: "ok",
      })
      setCopiedAgentId(agentId)
      toast.success(m.community_onboarding_desktop_install_cmd_copied())
    } catch (error) {
      if (!(error instanceof DOMException && error.name === "AbortError")) {
        toast.error(m.community_messages_copy_failed())
      }
    }
  }

  const handleBackToInstallList = () => {
    setInstallAgentId(null)
    setTroubleshootOpen(false)
    setMutedFeedbackStep(`${noAgentsScope}:`)
    setCopiedAgentId(null)
  }

  return (
    <Dialog
      open={open}
      disablePointerDismissal={!dismissible}
      onOpenChange={(nextOpen, details) => {
        if (nextOpen) return
        if (!dismissible) {
          details.cancel()
          return
        }
        setInstallAgentId(null)
        setTroubleshootOpen(false)
        setCopiedAgentId(null)
        onSkip?.()
      }}
      onOpenChangeComplete={onOpenChangeComplete}
    >
      <DialogContent
        data-alook={DESKTOP_ONBOARDING_DIALOG_MARKER}
        data-testid={tid.desktopOnboardingDialog}
        data-state-kind={state.kind}
        showCloseButton={false}
        initialFocus={false}
        className={cn(
          isConnecting
            ? "gap-0 sm:max-w-88"
            : isPicking || isNoAgents
              ? "gap-5 p-6 sm:max-w-115"
              : "gap-5 p-6 sm:max-w-100",
        )}
      >
        {state.kind === "connecting" ? (
          <div className="relative flex min-h-60 flex-col items-center justify-center text-center">
            <div
              data-slot="desktop-onboarding-connecting-stack"
              className={cn(
                "flex w-full flex-col items-center gap-2 transition-transform duration-300 ease-out motion-reduce:transition-none",
                isSkipReady ? "-translate-y-5" : "translate-y-1.5",
              )}
            >
              <div className="flex h-24 w-32 items-center justify-center">
                <AlookLoading size={128} label={community_shell_onboarding_setting_up()} />
              </div>
              <DialogTitle>
                <span className="block font-brand text-3xl leading-tight font-bold tracking-tight text-primary">
                  {community_shell_onboarding_setting_up()}
                </span>
              </DialogTitle>
              <DialogDescription className="sr-only">
                {community_shell_onboarding_setting_up_desc()}
              </DialogDescription>
              <div
                role="progressbar"
                aria-label={community_shell_setup_progress_aria()}
                aria-valuemin={0}
                aria-valuemax={100}
                aria-valuenow={connectProgressPercent}
                data-slot="desktop-onboarding-progress"
                className="mt-1 h-1.5 w-full max-w-60 overflow-hidden rounded-full border border-border/60"
                style={{
                  background: "var(--surface-recessed)",
                  boxShadow: "var(--surface-recessed-shadow)",
                }}
              >
                <div
                  data-slot="desktop-onboarding-progress-fill"
                  className="h-full w-full origin-left rounded-full bg-primary will-change-transform transition-transform duration-700 ease-out motion-reduce:transition-none"
                  style={{ transform: `scaleX(${connectProgress})` }}
                />
              </div>
              <p
                role="status"
                aria-live="polite"
                data-slot="desktop-onboarding-reassurance"
                className="flex min-h-11 max-w-[30ch] items-start justify-center pt-0.5 text-center text-xs leading-relaxed text-muted-foreground text-balance"
              >
                {connectReassurance}
              </p>
            </div>
            <div
              aria-hidden={!isSkipReady || undefined}
              className={cn(
                "absolute inset-x-0 -bottom-1.5 flex justify-center transition-transform duration-300 ease-out motion-reduce:transition-none",
                isSkipReady ? "translate-y-0" : "pointer-events-none translate-y-2",
              )}
            >
              <span
                className={cn(
                  "inline-flex transition-opacity duration-300 ease-out motion-reduce:transition-none",
                  isSkipReady ? "opacity-100" : "opacity-0",
                )}
              >
                <Button
                  type="button"
                  variant="ghost"
                  size="sm"
                  tabIndex={isSkipReady ? 0 : -1}
                  className="h-8 text-xs text-muted-foreground hover:text-foreground"
                  data-testid={isSkipReady ? tid.desktopOnboardingSkip : undefined}
                  onClick={isSkipReady ? onSkip : undefined}
                >
                  {community_shell_onboarding_skip()}
                </Button>
              </span>
            </div>
          </div>
        ) : state.kind === "pick-agent" ? (
          <>
            <DialogHeader className="gap-1.5 text-left">
              <DialogTitle className="text-xl leading-snug font-semibold tracking-tight">
                {community_shell_onboarding_pick_agent()}
              </DialogTitle>
              <DialogDescription className="leading-relaxed">
                {community_shell_onboarding_pick_start_desc()}
              </DialogDescription>
            </DialogHeader>

            <div className="flex flex-col gap-3">
              <FieldSet disabled={isStarting}>
                <RadioGroup
                  value={state.startingAgentId ?? ""}
                  onValueChange={(nextId) => {
                    if (isStarting || typeof nextId !== "string") return
                    const agent = state.agents.find((item) => item.id === nextId)
                    if (agent) onPickAgent?.(agent)
                  }}
                  disabled={isStarting}
                  aria-label={community_shell_onboarding_pick_agent()}
                >
                  <div
                    className={cn(
                      "grid gap-2",
                      state.agents.length === 1 ? "grid-cols-1" : "grid-cols-1 sm:grid-cols-2",
                    )}
                  >
                    {state.agents.map((agent) => {
                      const itemId = `${id}-${agent.id}`
                      const active = state.startingAgentId === agent.id
                      return (
                        <FieldLabel
                          key={agent.id}
                          htmlFor={itemId}
                          data-testid={tid.desktopOnboardingAgentOption(agent.id)}
                          data-starting={active ? "true" : undefined}
                          data-selected={active || undefined}
                          data-disabled={isStarting || undefined}
                          className={cn(
                            "min-h-14 cursor-pointer justify-center rounded-lg border-0 bg-transparent px-3 py-3 text-left shadow-none transition-colors duration-150 has-[>[data-slot=field]]:rounded-lg has-[>[data-slot=field]]:border-0 *:data-[slot=field]:p-0 hover:bg-accent/50 active:bg-accent has-focus-visible:ring-3 has-focus-visible:ring-ring/40 data-[disabled=true]:cursor-not-allowed data-[disabled=true]:opacity-50",
                            active && "bg-accent opacity-100",
                          )}
                        >
                          <Field
                            orientation="horizontal"
                            className="items-center gap-3 has-[>[data-slot=field-content]]:items-center"
                          >
                            <RadioGroupItem
                              id={itemId}
                              value={agent.id}
                              disabled={isStarting}
                              className="shrink-0"
                            />
                            <span
                              aria-hidden="true"
                              className="grid size-5 shrink-0 place-items-center text-foreground"
                            >
                              <ProviderLogo provider={agent.id} className="size-5" />
                            </span>
                            <FieldContent className="min-w-0 flex-row items-center justify-between gap-2">
                              <FieldTitle className="truncate">{agent.label}</FieldTitle>
                              {active ? (
                                <Loader2
                                  aria-hidden="true"
                                  className="size-3.5 shrink-0 animate-spin text-muted-foreground motion-reduce:animate-none"
                                />
                              ) : null}
                            </FieldContent>
                          </Field>
                        </FieldLabel>
                      )
                    })}
                  </div>
                </RadioGroup>
              </FieldSet>
              {state.error ? (
                <p role="alert" className="text-xs text-destructive">
                  {state.error}
                </p>
              ) : null}
            </div>
          </>
        ) : state.kind === "no-agents" ? (
          selectedInstallGuide ? (
            <>
              <DialogHeader className="gap-1.5 text-left">
                <div className="flex items-center justify-between gap-3">
                  <DialogTitle
                    className={cn(
                      "flex min-w-0 items-center gap-2.5 text-xl",
                      "leading-snug font-semibold tracking-tight",
                    )}
                  >
                    <span
                      aria-hidden="true"
                      className="grid size-6 shrink-0 place-items-center text-foreground"
                    >
                      <ProviderLogo provider={selectedInstallGuide.id} className="size-5" />
                    </span>
                    <span className="truncate">
                      {community_machines_install_agent_aria({ agent: selectedInstallGuide.name })}
                    </span>
                  </DialogTitle>
                  <a
                    href={selectedInstallGuide.docsUrl}
                    target="_blank"
                    rel="noopener noreferrer"
                    onClick={(event) => {
                      trackDesktopOnboardingEvent({
                        stage: "no_agents_docs",
                        target: selectedInstallGuide.id,
                        outcome: "ok",
                      })
                      void handleMessageExternalLinkClick(event, event.currentTarget.href)
                    }}
                    className="inline-flex shrink-0 items-center gap-1 rounded-md px-2 py-1 text-xs text-muted-foreground transition-colors hover:bg-accent/60 hover:text-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
                  >
                    <span>{community_shell_onboarding_docs()}</span>
                    <ArrowUpRight aria-hidden="true" className="size-3.5" />
                  </a>
                </div>
                <DialogDescription className="leading-relaxed">
                  {community_shell_onboarding_terminal_hint()}
                </DialogDescription>
              </DialogHeader>

              <div className="flex flex-col gap-2">
                <div className="flex min-w-0 items-center gap-1.5 rounded-lg border border-border/70 bg-muted/35 py-1.5 pr-1.5 pl-3 font-mono text-xs">
                  <code title={selectedInstallCommand} className="min-w-0 flex-1 truncate text-foreground">
                    {selectedInstallCommand}
                  </code>
                  <IconButton
                    type="button"
                    variant="ghost"
                    size="icon-xs"
                    data-testid={tid.desktopOnboardingInstallCopy(selectedInstallGuide.id)}
                    aria-label={
                      selectedInstallCopied
                        ? common_state_copied()
                        : community_machines_pair_copy_command_tooltip()
                    }
                    tooltip={
                      selectedInstallCopied
                        ? common_state_copied()
                        : community_machines_pair_copy_command_tooltip()
                    }
                    onClick={() => {
                      void handleCopyInstallCommand(selectedInstallGuide.id, selectedInstallCommand)
                    }}
                    className="shrink-0 text-muted-foreground hover:text-foreground"
                  >
                    {selectedInstallCopied ? (
                      <Check aria-hidden="true" className="size-3.5 text-primary" />
                    ) : (
                      <Copy aria-hidden="true" className="size-3.5" />
                    )}
                  </IconButton>
                </div>
                {selectedInstallCopied ? (
                  <p role="status" className="text-xs font-medium text-primary">
                    {tools_shell_copied_sr()}
                  </p>
                ) : null}
                {detectedFailedNotice ? (
                  <p
                    data-slot="desktop-onboarding-detected-notice"
                    className={cn(
                      "rounded-lg border border-border/70 bg-muted/35 px-3 py-2",
                      "text-xs leading-relaxed text-muted-foreground",
                    )}
                  >
                    {detectedFailedNotice}
                  </p>
                ) : null}

                <div className="flex flex-col gap-1.5">
                  <Button
                    type="button"
                    variant="ghost"
                    size="sm"
                    data-testid={tid.desktopOnboardingTroubleshoot}
                    aria-expanded={troubleshootOpen}
                    onClick={() => {
                      const nextOpen = !troubleshootOpen
                      setTroubleshootOpen(nextOpen)
                      if (nextOpen) {
                        trackDesktopOnboardingEvent({
                          stage: "no_agents_troubleshoot",
                          target: selectedInstallGuide.id,
                          outcome: "ok",
                        })
                      }
                    }}
                    className="-ml-2 h-8 w-fit gap-1.5 px-2 text-xs text-muted-foreground hover:text-foreground"
                  >
                    <ChevronDown
                      aria-hidden="true"
                      className={cn(
                        "size-3.5 shrink-0 transition-transform duration-150 motion-reduce:transition-none",
                        troubleshootOpen ? "rotate-0" : "-rotate-90",
                      )}
                    />
                    <span>{community_shell_onboarding_already_installed()}</span>
                  </Button>
                  {troubleshootOpen ? (
                    <ul
                      className={cn(
                        "list-disc space-y-1 rounded-lg bg-muted/35",
                        "py-2.5 pr-3 pl-7 text-xs leading-relaxed text-muted-foreground",
                      )}
                    >
                      <li>
                        {community_shell_onboarding_troubleshoot_terminal()}
                      </li>
                      <li>
                        {community_shell_onboarding_troubleshoot_signin()}
                      </li>
                      <li>
                        {state.reprobeUnsupported
                          ? community_onboarding_no_agents_troubleshoot_reopen()
                          : community_onboarding_no_agents_troubleshoot_refresh()}
                      </li>
                    </ul>
                  ) : null}
                </div>
              </div>

              <div className="flex flex-col items-center gap-2">
                <Button
                  type="button"
                  size="lg"
                  className="h-10 w-full"
                  data-testid={tid.desktopOnboardingRefresh}
                  disabled={state.refreshing}
                  onClick={() => {
                    setMutedFeedbackStep(null)
                    trackDesktopOnboardingEvent({
                      stage: "no_agents_refresh",
                      target: selectedInstallGuide.id,
                      outcome: "ok",
                    })
                    onRefresh?.()
                  }}
                >
                  <RefreshCw
                    aria-hidden="true"
                    className={cn(
                      "size-4",
                      state.refreshing && "animate-spin motion-reduce:animate-none",
                    )}
                  />
                  <span>
                    {state.refreshing
                      ? community_onboarding_no_agents_refreshing()
                      : community_onboarding_no_agents_refresh()}
                  </span>
                </Button>
                {showRefreshNone ? (
                  <p
                    role="status"
                    aria-live="polite"
                    data-slot="desktop-onboarding-refresh-status"
                    className="text-center text-xs text-muted-foreground"
                  >
                    {community_onboarding_no_agents_refresh_none()}
                  </p>
                ) : null}
                <Button
                  type="button"
                  variant="ghost"
                  size="sm"
                  className="h-9 gap-1.5 text-xs text-muted-foreground hover:text-foreground"
                  data-testid={tid.desktopOnboardingBack}
                  onClick={handleBackToInstallList}
                >
                  <ArrowLeft aria-hidden="true" className="size-3.5" />
                  <span>{common_action_back()}</span>
                </Button>
              </div>
            </>
          ) : (
            <>
              <DialogHeader className="gap-1.5 text-left">
                <DialogTitle className="text-xl leading-snug font-semibold tracking-tight">
                  {community_shell_onboarding_pick_agent()}
                </DialogTitle>
                <DialogDescription className="leading-relaxed">
                  {community_shell_onboarding_pick_install_desc()}
                </DialogDescription>
              </DialogHeader>

              {detectedFailedNotice ? (
                <p
                  data-slot="desktop-onboarding-detected-notice"
                  className={cn(
                    "rounded-lg border border-border/70 bg-muted/35 px-3 py-2",
                    "text-xs leading-relaxed text-muted-foreground",
                  )}
                >
                  {detectedFailedNotice}
                </p>
              ) : null}

              <FieldSet>
                <RadioGroup
                  value=""
                  onValueChange={(nextId) => {
                    if (typeof nextId !== "string") return
                    const guide = DESKTOP_AGENT_INSTALL_GUIDES.find((item) => item.id === nextId)
                    if (!guide) return
                    setInstallAgentId(guide.id)
                    setTroubleshootOpen(false)
                    setMutedFeedbackStep(`${noAgentsScope}:${guide.id}`)
                    setCopiedAgentId(null)
                    trackDesktopOnboardingEvent({
                      stage: "no_agents_pick",
                      target: guide.id,
                      outcome: "ok",
                    })
                  }}
                  aria-label={community_shell_onboarding_pick_agent()}
                >
                  <div className="grid grid-cols-1 gap-2 sm:grid-cols-2">
                    {DESKTOP_AGENT_INSTALL_GUIDES.map((guide) => {
                      const itemId = `${id}-install-${guide.id}`
                      return (
                        <FieldLabel
                          key={guide.id}
                          htmlFor={itemId}
                          data-testid={tid.desktopOnboardingInstallCard(guide.id)}
                          className="min-h-14 cursor-pointer justify-center rounded-lg border-0 bg-transparent px-3 py-3 text-left shadow-none transition-colors duration-150 has-[>[data-slot=field]]:rounded-lg has-[>[data-slot=field]]:border-0 *:data-[slot=field]:p-0 hover:bg-accent/50 active:bg-accent has-focus-visible:ring-3 has-focus-visible:ring-ring/40"
                        >
                          <Field
                            orientation="horizontal"
                            className="items-center gap-3 has-[>[data-slot=field-content]]:items-center"
                          >
                            <RadioGroupItem
                              id={itemId}
                              value={guide.id}
                              className="shrink-0"
                            />
                            <span
                              aria-hidden="true"
                              className="grid size-5 shrink-0 place-items-center text-foreground"
                            >
                              <ProviderLogo provider={guide.id} className="size-5" />
                            </span>
                            <FieldContent className="min-w-0 flex-row items-center justify-between gap-2">
                              <FieldTitle className="truncate">{guide.name}</FieldTitle>
                            </FieldContent>
                          </Field>
                        </FieldLabel>
                      )
                    })}
                  </div>
                </RadioGroup>
              </FieldSet>

              <div className="flex flex-col items-center gap-2">
                {detectedFailedNotice ? (
                  <Button
                    type="button"
                    size="lg"
                    className="h-10 w-full"
                    data-testid={tid.desktopOnboardingRefresh}
                    disabled={state.refreshing}
                    onClick={() => {
                      setMutedFeedbackStep(null)
                      trackDesktopOnboardingEvent({
                        stage: "no_agents_refresh",
                        outcome: "ok",
                      })
                      onRefresh?.()
                    }}
                  >
                    <RefreshCw
                      aria-hidden="true"
                      className={cn(
                        "size-4",
                        state.refreshing && "animate-spin motion-reduce:animate-none",
                      )}
                    />
                    <span>
                      {state.refreshing
                        ? community_onboarding_no_agents_refreshing()
                        : community_onboarding_no_agents_refresh()}
                    </span>
                  </Button>
                ) : null}
                {showRefreshNone ? (
                  <p
                    role="status"
                    aria-live="polite"
                    data-slot="desktop-onboarding-refresh-status"
                    className="text-center text-xs text-muted-foreground"
                  >
                    {community_onboarding_no_agents_refresh_none()}
                  </p>
                ) : null}
                <Button
                  type="button"
                  variant="ghost"
                  size="sm"
                  className="h-9 text-xs text-muted-foreground hover:text-foreground"
                  data-testid={tid.desktopOnboardingSkip}
                  onClick={onSkip}
                >
                  {dismissLabel ?? community_shell_onboarding_skip()}
                </Button>
              </div>
            </>
          )
        ) : (
          <>
            <div className="flex flex-col items-center gap-4">
              <DesktopOnboardingEmblem />
              <DialogHeader className="items-center gap-1.5 text-center">
                <DialogTitle>{community_shell_onboarding_error_title()}</DialogTitle>
                <DialogDescription className="max-w-[34ch] text-balance leading-relaxed">
                  {state.message}
                </DialogDescription>
              </DialogHeader>
            </div>

            <div className="flex flex-col items-center gap-2">
              <Button
                type="button"
                size="lg"
                className="h-10 w-full"
                data-testid={tid.desktopOnboardingRetry}
                disabled={state.retrying}
                onClick={onRetry}
              >
                <RefreshCw
                  aria-hidden="true"
                  className={cn(
                    "size-4",
                    state.retrying && "animate-spin motion-reduce:animate-none",
                  )}
                />
                {state.retrying ? community_shell_onboarding_setting_up() : common_action_try_again()}
              </Button>
              <Button
                type="button"
                variant="ghost"
                size="sm"
                className="h-9 text-xs text-muted-foreground hover:text-foreground"
                data-testid={tid.desktopOnboardingSkip}
                onClick={onSkip}
              >
                {community_shell_onboarding_skip()}
              </Button>
            </div>
          </>
        )}
      </DialogContent>
    </Dialog>
  )
}

function DesktopOnboardingPromptLive({
  accountId,
  hasActiveShellOverlay,
  onOpenChangeComplete,
}: {
  accountId: string
  hasActiveShellOverlay: boolean
  onOpenChangeComplete?: (open: boolean) => void
}) {
  const {
    sessionActive,
    viewState,
    handlePickAgent,
    handleRefresh,
    handleRetry,
    handleSkip,
  } = useDesktopOnboarding({
    accountId,
    hasActiveShellOverlay,
  })

  return (
    <DesktopOnboardingDialog
      open={sessionActive}
      state={viewState}
      onPickAgent={(agent) => {
        void handlePickAgent(agent)
      }}
      onRefresh={handleRefresh}
      onRetry={handleRetry}
      onSkip={handleSkip}
      onOpenChangeComplete={onOpenChangeComplete}
    />
  )
}

function DesktopOnboardingPromptGate({
  accountId,
  hasActiveShellOverlay,
}: {
  accountId: string
  hasActiveShellOverlay: boolean
}) {
  const completed = useDesktopOnboardingCompleted(accountId)
  const [keepMounted, setKeepMounted] = useState(() => !completed)

  const handleOpenChangeComplete = useCallback(
    (nextOpen: boolean) => {
      if (!nextOpen && isDesktopOnboardingCompleted(accountId)) {
        setKeepMounted(false)
      }
    },
    [accountId],
  )

  if (completed && !keepMounted) {
    return null
  }

  return (
    <DesktopOnboardingPromptLive
      accountId={accountId}
      hasActiveShellOverlay={hasActiveShellOverlay}
      onOpenChangeComplete={handleOpenChangeComplete}
    />
  )
}

export function DesktopOnboardingPrompt({
  accountId,
  hasActiveShellOverlay = false,
}: {
  accountId: string
  hasActiveShellOverlay?: boolean
}) {
  const hydratedClient = useHydratedClient()
  const isPreview = useCommunityPreviewNavigation()
  const registry = useOptionalCommunityDbRegistry()

  if (!hydratedClient || isPreview || !registry || !isTauri() || !isDesktop()) {
    return null
  }

  return (
    <DesktopOnboardingPromptGate
      key={accountId}
      accountId={accountId}
      hasActiveShellOverlay={hasActiveShellOverlay}
    />
  )
}

function resolveMachineInstallPlatform(
  machine: MachineSummary | null | undefined,
): DesktopOnboardingInstallPlatform | undefined {
  if (machine?.platform === "win32") return "windows"
  if (machine?.platform === "linux") return "linux"
  if (machine?.platform === "darwin") return "macos"
  return undefined
}

export function AgentInstallDialog({
  open,
  onOpenChange,
  initialAgentId = null,
  machines = [],
  onRefreshMachines,
}: {
  open: boolean
  onOpenChange: (open: boolean) => void
  initialAgentId?: DesktopAgentInstallGuide["id"] | null
  machines?: readonly MachineSummary[]
  onRefreshMachines?: () => Promise<readonly MachineSummary[] | void>
}) {
  const [refreshing, setRefreshing] = useState(false)
  const [refreshNoneScope, setRefreshNoneScope] = useState<string | null>(null)
  const [reprobeUnsupported, setReprobeUnsupported] = useState(isLocalBridgeReprobeUnsupported)
  const targetMachine = firstOnlineMachineWithoutHealthyRuntime(machines)
  const scopeKey = `${open}:${targetMachine?.id ?? ""}:${initialAgentId ?? ""}`
  const detectedFailedAgents = extractFailedDetectedDesktopAgents(targetMachine)
  const handleRefresh = useCallback(() => {
    if (refreshing) return
    setRefreshing(true)
    setRefreshNoneScope(null)
    void (async () => {
      try {
        if (targetMachine && isTauri() && isDesktop()) {
          const reprobe = await reprobeLocalBridgeRuntimes(targetMachine.id).catch(() => null)
          if (reprobe?.unsupported) setReprobeUnsupported(true)
        }
        const refreshed = (await onRefreshMachines?.()) ?? machines
        if (refreshed.some((machine) => hasHealthyRuntime(machine))) {
          onOpenChange(false)
        } else {
          setRefreshNoneScope(scopeKey)
        }
      } catch {
        setRefreshNoneScope(scopeKey)
      } finally {
        setRefreshing(false)
      }
    })()
  }, [machines, onOpenChange, onRefreshMachines, refreshing, scopeKey, targetMachine])

  return (
    <DesktopOnboardingDialog
      open={open}
      state={{
        kind: "no-agents",
        refreshing,
        detectedFailedAgents,
        refreshFeedback: !refreshing && refreshNoneScope === scopeKey ? "none-found" : null,
        reprobeUnsupported,
      }}
      platform={resolveMachineInstallPlatform(targetMachine)}
      initialAgentId={initialAgentId}
      dismissLabel={community_bots_tasks_close_tooltip()}
      onRefresh={handleRefresh}
      onSkip={() => onOpenChange(false)}
    />
  )
}
