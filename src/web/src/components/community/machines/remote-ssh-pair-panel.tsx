"use client"

import { useState, type ReactNode } from "react"
import { toast } from "sonner"
import * as m from "#paraglide/messages"
import {
  Check, ChevronDown, CircleAlert, Copy, KeyRound, Monitor, Search, Shield, ShieldAlert,
} from "@/components/icons/lucide"
import { PresenceStatus } from "@/components/community/presence-status"
import { Badge } from "@/components/ui/badge"
import { Button } from "@/components/ui/button"
import { IconButton } from "@/components/ui/icon-button"
import { Input } from "@/components/ui/input"
import { Skeleton } from "@/components/ui/skeleton"
import { SkeletonGroup } from "@/components/ui/skeleton-group"
import { StepNumber, type StepNumberState } from "@/components/ui/step-number"
import {
  useSshRemotePair, type SshActiveTarget, type SshUiError, type SshUiStepId,
} from "@/hooks/community/use-ssh-remote-pair"
import { copyTextToClipboard } from "@/lib/clipboard"
import {
  formatSshAddress, matchExistingMachineForSshHost, parseManualSshInput,
  type DiscoveredSshHost, type ExistingSshMachineRef,
} from "@/lib/community/desktop-ssh-remote"
import { cn } from "@/lib/utils"

type ErrorSpec = [() => string, () => string, "warning" | "destructive", typeof CircleAlert, boolean?]

const STEPS: ReadonlyArray<[SshUiStepId, () => string, () => string]> = [
  ["connect", m.community_machines_pair_ssh_step_connect, m.community_machines_pair_ssh_step_connect_detail],
  ["setup", m.community_shell_onboarding_setting_up_desc, m.community_machines_pair_ssh_step_setup_detail],
  ["start", m.community_machines_pair_ssh_step_start, m.community_machines_pair_ssh_step_start_detail],
  ["online", m.community_machines_pair_ssh_step_online, m.community_machines_pair_ssh_step_online_detail],
]

const GENERIC_ERR: ErrorSpec = [
  m.community_machines_pair_ssh_error_generic_title,
  m.community_machines_pair_ssh_error_generic_body, "destructive", CircleAlert,
]
const UNREACHABLE_ERR: ErrorSpec = [
  m.community_machines_pair_ssh_error_unreachable_title,
  m.community_machines_pair_ssh_error_unreachable_body, "destructive", CircleAlert,
]
const ERROR_SPECS: Partial<Record<SshUiError["code"], ErrorSpec>> = {
  unknown_host_key: [
    m.community_machines_pair_ssh_host_key_unknown_title,
    m.community_machines_pair_ssh_host_key_unknown_body, "warning", Shield,
  ],
  host_key_changed: [
    m.community_machines_pair_ssh_host_key_changed_title,
    m.community_machines_pair_ssh_host_key_changed_body, "destructive", ShieldAlert,
  ],
  auth_required: [
    m.community_machines_pair_ssh_auth_title, m.community_machines_pair_ssh_auth_body, "warning", KeyRound, true,
  ],
  busy: [
    m.community_machines_pair_ssh_error_busy_title,
    m.community_machines_pair_ssh_error_busy_body, "warning", CircleAlert,
  ],
  unsupported_platform: [
    m.community_machines_pair_ssh_error_unsupported_title,
    m.community_machines_pair_ssh_error_unsupported_body, "warning", CircleAlert, true,
  ],
  connection_failed: UNREACHABLE_ERR,
  download_failed: UNREACHABLE_ERR,
}

function HostRowCard({
  alias, address, hasProxy, recent, offline, hostAttr, responsive, trailing,
}: {
  alias: string
  address: string
  hasProxy?: boolean
  recent?: boolean
  offline?: boolean
  hostAttr?: string
  responsive?: boolean
  trailing?: ReactNode
}) {
  const layout = responsive
    ? "flex-col @xs:flex-row @xs:items-center @xs:justify-between" : "items-center justify-between"
  const tag = hasProxy
    ? m.community_machines_pair_ssh_badge_proxy_jump() : recent ? m.common_label_recent() : null
  return (
    <div data-ssh-host={hostAttr} className={cn("flex min-w-0 gap-3 rounded-xl bg-muted/40 px-3.5 py-3", layout)}>
      <div className="flex min-w-0 flex-1 items-center gap-3">
        <Monitor aria-hidden="true" className="size-4 shrink-0 text-foreground/75" />
        <div className="flex min-w-0 flex-1 flex-col gap-0.5">
          <div className="flex min-w-0 items-center gap-1.5">
            <span className="truncate text-sm font-medium leading-snug text-foreground">{alias}</span>
            {tag && (
              <Badge variant="outline" className={cn("font-normal", !hasProxy && "text-muted-foreground")}>{tag}</Badge>
            )}
            {offline && (
              <Badge variant="outline" className="font-normal text-muted-foreground">
                {m.community_shell_daemon_update_status_offline()}
              </Badge>
            )}
          </div>
          <span className="truncate font-mono text-xs leading-normal tabular-nums text-muted-foreground">
            {address}
          </span>
        </div>
      </div>
      {trailing}
    </div>
  )
}

export function RemoteSshPairPanel({
  hosts, existingMachines, loadingHosts = false, machineId, connectedHostname,
  onEnsureToken, onResetPairing, onSwitchToManual,
}: {
  hosts: readonly DiscoveredSshHost[]
  existingMachines?: readonly ExistingSshMachineRef[]
  loadingHosts?: boolean
  machineId?: string
  connectedHostname: string | null
  onEnsureToken: (targetMachineId?: string) => Promise<string | null>
  onResetPairing?: () => void
  onSwitchToManual: () => void
}) {
  const [query, setQuery] = useState("")
  const [manualOpen, setManualOpen] = useState(false)
  const [manualAddress, setManualAddress] = useState("")
  const [copiedCommand, setCopiedCommand] = useState(false)
  const { flow, startConnection, cancel, reset } = useSshRemotePair({
    connectedHostname, defaultMachineId: machineId, onEnsureToken,
  })

  const q = query.trim().toLowerCase()
  const filteredHosts = q
    ? hosts.filter((h) => [h.alias, h.hostname, h.user ?? ""].some((v) => v.toLowerCase().includes(q))) : hosts
  const parsedManual = parseManualSshInput(manualAddress)
  const manualTarget = parsedManual?.target
  const manualMatch = manualTarget
    ? matchExistingMachineForSshHost({ alias: manualTarget, hostname: manualTarget }, existingMachines, machineId)
    : null
  const showManualForm = manualOpen || (!loadingHosts && hosts.length === 0)

  const connectTarget = (target: SshActiveTarget) => {
    if (connectedHostname) onResetPairing?.()
    setCopiedCommand(false)
    void startConnection(target)
  }

  const handleConnectManual = (event: React.SyntheticEvent<HTMLFormElement>) => {
    event.preventDefault()
    if (!parsedManual) return
    const { target, user, port } = parsedManual
    connectTarget({
      alias: target, target, user, port, source: "manual",
      address: formatSshAddress({ hostname: target, user: user ?? null, port: port ?? null }),
      reconnectMachineId: manualMatch && manualMatch.status !== "online" ? manualMatch.id : undefined,
    })
  }

  const backToHosts = (clearPairing = false) => {
    setCopiedCommand(false)
    if (clearPairing) onResetPairing?.()
    reset()
  }

  const handleCopyCommand = async (command: string) => {
    try {
      await copyTextToClipboard(command)
      setCopiedCommand(true)
      toast.success(m.security_cmd_copied_aria())
    } catch {
      toast.error(m.community_messages_copy_failed())
    }
  }

  if (flow.kind === "progress") {
    const activeIndex = STEPS.findIndex(([id]) => id === flow.activeStep)
    return (
      <div className="flex flex-col gap-6" data-ssh-view="progress">
        <HostRowCard
          alias={flow.target.alias} address={flow.target.address} hasProxy={flow.target.hasProxy}
          trailing={flow.completed ? <PresenceStatus online label={m.common_status_online()} /> : null}
        />
        <ol className="flex flex-col gap-4">
          {STEPS.map(([id, label, detail], index) => {
            const state: StepNumberState = flow.completed || index < activeIndex
              ? "done" : index === activeIndex ? "active" : "pending"
            const showDetail = (state === "active" && !flow.completed) || (id === "online" && flow.completed)
            const toneClass = state === "pending" ? "text-muted-foreground" : "text-foreground"
            return (
              <li key={id} className="flex items-start gap-3">
                <StepNumber
                  step={index + 1} state={state} showCheckWhenDone spinning={!flow.completed && state === "active"}
                />
                <div className="flex min-w-0 flex-1 flex-col gap-0.5">
                  <span className={cn("font-heading text-sm font-medium leading-6 tracking-tight", toneClass)}>
                    {label()}
                  </span>
                  {showDetail && <span className="text-xs leading-relaxed text-muted-foreground">{detail()}</span>}
                </div>
              </li>
            )
          })}
        </ol>
        <div className="flex items-center gap-2">
          {flow.completed ? (
            <Button
              type="button" variant="ghost" size="sm" onClick={() => backToHosts(true)}
              className="-ml-2 text-muted-foreground hover:text-foreground"
            >
              {m.community_machines_pair_ssh_connect_another()}
            </Button>
          ) : (
            <Button type="button" variant="secondary" size="sm" onClick={cancel}>{m.common_action_cancel()}</Button>
          )}
        </div>
      </div>
    )
  }

  if (flow.kind === "error") {
    const [errorTitle, errorBody, tone, ErrorIcon, suggestManual] = ERROR_SPECS[flow.error.code] ?? GENERIC_ERR
    const iconTone = tone === "destructive" ? "text-destructive" : "text-warning"
    return (
      <div className="flex flex-col gap-6" data-ssh-view="error" data-ssh-error={flow.error.code}>
        <HostRowCard alias={flow.target.alias} address={flow.target.address} hasProxy={flow.target.hasProxy} />
        <div className="flex flex-col gap-4 rounded-xl bg-muted/40 p-4" role="alert">
          <div className="flex min-w-0 flex-col gap-1.5">
            <h3
              className={cn(
                "flex items-center gap-2 font-heading text-sm font-medium leading-snug",
                "tracking-tight text-foreground",
              )}
            >
              <ErrorIcon aria-hidden="true" className={cn("size-4 shrink-0", iconTone)} />
              <span>{errorTitle()}</span>
            </h3>
            <p className="text-sm leading-relaxed text-muted-foreground">{errorBody()}</p>
          </div>
          {flow.error.recoveryCommand && (
            <div data-slot="command-block" className="flex min-w-0 items-center gap-2 rounded-lg font-mono text-xs">
              <code title={flow.error.recoveryCommand} className="min-w-0 flex-1 truncate leading-relaxed tabular-nums">
                {flow.error.recoveryCommand}
              </code>
              <IconButton
                type="button" variant="ghost" size="icon-xs"
                onClick={() => void handleCopyCommand(flow.error.recoveryCommand!)}
                className="shrink-0 text-muted-foreground hover:text-foreground"
                tooltip={copiedCommand ? m.common_action_done() : m.community_machines_pair_copy_command_tooltip()}
                aria-label={m.community_machines_pair_copy_command_tooltip()}
              >
                {copiedCommand ? <Check className="size-3.5" /> : <Copy className="size-3.5" />}
              </IconButton>
            </div>
          )}
          <div className="flex flex-wrap items-center gap-2">
            {suggestManual && (
              <Button type="button" size="sm" onClick={onSwitchToManual}>
                {m.community_machines_pair_ssh_switch_manual()}
              </Button>
            )}
            <Button
              type="button" variant={suggestManual ? "secondary" : "default"} size="sm"
              onClick={() => connectTarget(flow.target)}
            >
              {m.common_action_try_again()}
            </Button>
            <Button
              type="button" variant="ghost" size="sm" className="text-muted-foreground hover:text-foreground"
              onClick={() => backToHosts()}
            >
              {m.community_machines_pair_ssh_back_to_hosts()}
            </Button>
          </div>
        </div>
      </div>
    )
  }

  const isManualOnline = manualMatch?.status === "online"
  const manualActionLabel = manualMatch && !isManualOnline
    ? m.community_machines_action_reconnect() : m.community_machines_pair_ssh_connect()
  const manualOnlineName = manualMatch?.displayName?.trim() || manualMatch?.hostname || ""

  return (
    <div className="flex flex-col gap-6" data-ssh-view="hosts">
      <p className="text-sm leading-relaxed text-muted-foreground">{m.community_machines_pair_ssh_intro()}</p>
      {hosts.length > 0 ? (
        <div className="flex flex-col gap-3">
          <div className="relative">
            <Search
              aria-hidden="true"
              className="pointer-events-none absolute top-1/2 left-2.5 size-3.5 -translate-y-1/2 text-muted-foreground"
            />
            <Input
              type="search" value={query} onChange={(event) => setQuery(event.target.value)}
              placeholder={m.community_machines_pair_ssh_search_placeholder()}
              aria-label={m.community_machines_pair_ssh_search_aria()} className="pl-8"
            />
          </div>
          <div className="flex flex-col gap-2">
            <span className="text-xs font-medium text-muted-foreground">
              {m.community_machines_pair_ssh_saved_hosts()}
            </span>
            {filteredHosts.length > 0 ? (
              <div className="@container flex flex-col gap-2">
                {filteredHosts.map((host) => {
                  const matched = matchExistingMachineForSshHost(host, existingMachines, machineId)
                  const online = matched?.status === "online"
                  const offline = Boolean(matched && !online)
                  const address = formatSshAddress(host)
                  return (
                    <HostRowCard
                      key={host.id} hostAttr={host.alias} alias={host.alias} address={address}
                      hasProxy={host.hasProxy} recent={host.source === "known_hosts"} offline={offline} responsive
                      trailing={online ? (
                        <PresenceStatus online label={m.community_bots_trigger_connected()} className="shrink-0" />
                      ) : (
                        <Button
                          type="button" variant="secondary" size="sm" className="w-full shrink-0 @xs:w-auto"
                          onClick={() => connectTarget({
                            alias: host.alias, address, target: host.alias,
                            user: host.user ?? undefined, port: host.port !== 22 ? host.port : undefined,
                            hasProxy: host.hasProxy, source: host.source,
                            reconnectMachineId: offline && matched ? matched.id : undefined,
                          })}
                        >
                          {offline
                            ? m.community_machines_action_reconnect() : m.community_machines_pair_ssh_connect()}
                        </Button>
                      )}
                    />
                  )
                })}
              </div>
            ) : (
              <p className="rounded-xl bg-muted/40 px-3.5 py-4 text-sm text-muted-foreground">
                {m.community_machines_pair_ssh_no_matches({ query: query.trim() })}
              </p>
            )}
          </div>
        </div>
      ) : loadingHosts ? (
        <SkeletonGroup
          role="status" aria-busy="true" aria-label={m.community_machines_pair_ssh_discovering()}
          className="flex flex-col gap-2"
        >
          <span className="sr-only">{m.community_machines_pair_ssh_discovering()}</span>
          {[0, 1, 2].map((index) => <Skeleton key={index} className="h-12 w-full rounded-xl" />)}
        </SkeletonGroup>
      ) : (
        <p className="rounded-xl bg-muted/40 px-3.5 py-4 text-sm leading-relaxed text-muted-foreground">
          {m.community_machines_pair_ssh_empty()}
        </p>
      )}

      <div className="@container flex flex-col gap-2">
        {hosts.length > 0 && (
          <Button
            type="button" variant="ghost" size="sm" aria-expanded={showManualForm}
            onClick={() => setManualOpen((open) => !open)}
            className={cn(
              "-ml-2 h-11 w-fit gap-1.5 px-2 text-xs text-muted-foreground hover:text-foreground sm:h-7",
              "aria-expanded:bg-transparent aria-expanded:text-muted-foreground",
              "aria-expanded:hover:bg-control-ghost-hover aria-expanded:hover:text-foreground",
            )}
          >
            <ChevronDown
              aria-hidden="true"
              className={cn(
                "size-3.5 shrink-0 transition-transform duration-150 motion-reduce:transition-none",
                showManualForm ? "rotate-0" : "-rotate-90",
              )}
            />
            {m.community_machines_pair_ssh_connect_by_address()}
          </Button>
        )}

        {showManualForm && (
          <form onSubmit={handleConnectManual} className="flex flex-col gap-2 rounded-xl bg-muted/40 p-3.5">
            <div className="flex flex-col gap-2 @xs:flex-row @xs:items-center">
              <Input
                type="text" value={manualAddress} onChange={(event) => setManualAddress(event.target.value)}
                placeholder={m.community_machines_pair_ssh_address_placeholder()}
                aria-label={m.community_machines_pair_ssh_address_label()}
                autoCapitalize="none" autoCorrect="off" spellCheck={false}
                className="min-w-0 flex-1 font-mono tabular-nums"
              />
              <Button type="submit" size="sm" disabled={!parsedManual} className="w-full shrink-0 @xs:w-auto">
                {manualActionLabel}
              </Button>
            </div>
            <p
              role={isManualOnline ? "status" : undefined}
              className={cn("text-xs leading-relaxed", isManualOnline ? "text-warning" : "text-muted-foreground")}
            >
              {isManualOnline
                ? m.community_machines_pair_ssh_already_connected_hint({ name: manualOnlineName })
                : m.community_machines_pair_ssh_manual_hint()}
            </p>
          </form>
        )}
      </div>
    </div>
  )
}
