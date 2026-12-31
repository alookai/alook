import { useQuery } from "@tanstack/react-query"
import { isDesktop, isTauri, tauriInvoke } from "@alook/shared"
import {
  MACHINE_SSH_ENROLL_EVENT,
  type MachineSshEnrollErrorCode,
  type MachineSshEnrollTarget,
} from "@alook/shared/analytics"
import { trackAnalyticsEvent } from "@/lib/analytics-foundation"
import { isLocalServiceEnvironment } from "@/lib/utils"
import { isOutdatedNativeError } from "./native-error"

export type DiscoveredSshHost = {
  id: string
  alias: string
  hostname: string
  user: string | null
  port: number
  source: "ssh_config" | "known_hosts"
  hasProxy: boolean
}

export type SshPairErrorCode = Exclude<MachineSshEnrollErrorCode, "" | "token_failed" | "unknown">

export type SshPairProgressEvent = {
  runId: string
  stage: "confirm" | "connect" | "install" | "activate" | "done" | "error"
  status: "running" | "ok" | "error"
  errorCode?: SshPairErrorCode
}

export type SshRemotePairResult = {
  ok: boolean
  runId: string
  errorCode?: SshPairErrorCode
  recoveryCommand?: string
}

export type ExistingSshMachineRef = {
  id: string
  hostname: string
  displayName?: string | null
  status?: string | null
}

type ChannelCtor = new <T = unknown>() => { onmessage: (payload: T) => void }
type TauriCoreWindow = Window & { __TAURI__?: { core?: { Channel?: ChannelCtor } } }

const IPV4_RE = /^\d{1,3}(?:\.\d{1,3}){3}$/
const HOSTNAME_RE = /^[a-z0-9](?:[a-z0-9.-]*[a-z0-9])?$/
const BAD_SSH_CHARS_RE = /[\u0000-\u001f\u007f\s'"`\\;|&$()<>*?!%#,{}]/u

let sshIpcUnsupported = false

function invokeSshWithProgress(
  command: "ssh_remote_pair_prepare" | "ssh_remote_pair_activate",
  args: Record<string, unknown>,
  onProgress?: (event: SshPairProgressEvent) => void,
): Promise<SshRemotePairResult> {
  const Ctor = typeof window !== "undefined" ? (window as TauriCoreWindow).__TAURI__?.core?.Channel : undefined
  if (typeof Ctor !== "function") return tauriInvoke<SshRemotePairResult>(command, args)
  const channel = new Ctor<SshPairProgressEvent>()
  channel.onmessage = (payload) => {
    if (onProgress && payload && typeof payload === "object" && typeof payload.runId === "string") onProgress(payload)
  }
  return tauriInvoke<SshRemotePairResult>(command, { ...args, onProgress: channel })
}

export function formatSshAddress(host: { hostname: string; user?: string | null; port?: number | null }): string {
  const user = host.user ? `${host.user}@` : ""
  const port = host.port && host.port !== 22 ? `:${host.port}` : ""
  return `${user}${host.hostname}${port}`
}

export function parseManualSshInput(raw: string): { target: string; user?: string; port?: number } | null {
  const trimmed = raw.trim()
  if (!trimmed || trimmed.startsWith("-") || trimmed.includes("://") || BAD_SSH_CHARS_RE.test(trimmed)) return null
  const atIdx = trimmed.lastIndexOf("@")
  if (atIdx === 0) return null
  const user = atIdx > 0 ? trimmed.slice(0, atIdx) : undefined
  const hostPort = atIdx > 0 ? trimmed.slice(atIdx + 1) : trimmed
  if ((user && (user.startsWith("-") || user.includes("@"))) || !hostPort || hostPort.startsWith("-")) return null
  let target = hostPort
  let port: number | undefined
  const bracket = /^\[([^\]]+)\](?::(\d+))?$/.exec(hostPort)
  if (bracket) {
    target = bracket[1] ?? ""
    port = bracket[2] ? Number(bracket[2]) : undefined
  } else if ((hostPort.match(/:/g) ?? []).length === 1) {
    const [h, p] = hostPort.split(":")
    target = h ?? ""
    port = Number(p)
  }
  if (port !== undefined && (!Number.isInteger(port) || port < 1 || port > 65535)) return null
  if (!target || target.startsWith("-") || target === "." || target === "..") return null
  return { target, ...(user ? { user } : {}), ...(port ? { port } : {}) }
}

function hostMatchKeys(raw: string | null | undefined, allowShortLabel: boolean): string[] {
  const cleaned = typeof raw === "string" ? raw.trim().toLowerCase().replace(/\.+$/, "") : ""
  if (!cleaned) return []
  const keys = [cleaned]
  if (IPV4_RE.test(cleaned) || cleaned.includes(":")) return keys
  if (cleaned.endsWith(".local") && cleaned.length > 6) keys.push(cleaned.slice(0, -6))
  if (allowShortLabel && HOSTNAME_RE.test(cleaned) && cleaned.includes(".")) {
    const label = cleaned.split(".")[0] ?? ""
    if (label.length >= 2 && !/^\d+$/.test(label)) keys.push(label)
  }
  return keys
}

export function matchExistingMachineForSshHost(
  host: { alias?: string | null; hostname: string },
  machines: readonly ExistingSshMachineRef[] | undefined,
  preferredMachineId?: string,
): ExistingSshMachineRef | null {
  if (!machines?.length) return null
  const hostKeys = new Set([...hostMatchKeys(host.alias, true), ...hostMatchKeys(host.hostname, true)])
  if (!hostKeys.size) return null
  const matches = machines.filter((machine) =>
    [...hostMatchKeys(machine.hostname, true), ...hostMatchKeys(machine.displayName, false)]
      .some((key) => hostKeys.has(key)),
  )
  return (preferredMachineId && matches.find((m) => m.id === preferredMachineId))
    || matches.find((m) => m.status === "online")
    || matches[0]
    || null
}

export async function discoverSshHosts(): Promise<{
  sshAvailable: boolean
  hosts: readonly DiscoveredSshHost[]
  unsupported?: boolean
}> {
  if (!isTauri() || !isDesktop() || sshIpcUnsupported) {
    return { sshAvailable: false, hosts: [], unsupported: sshIpcUnsupported }
  }
  try {
    const raw = await tauriInvoke<{ sshAvailable?: boolean; hosts?: Array<Partial<DiscoveredSshHost>> }>(
      "ssh_discover_hosts",
    )
    const hosts: DiscoveredSshHost[] = (raw?.hosts ?? []).flatMap((item, index) => {
      const alias = item?.alias?.trim() || item?.hostname?.trim() || ""
      if (!alias) return []
      const source = item?.source === "known_hosts" ? "known_hosts" : "ssh_config"
      const port = Number.isInteger(item?.port) && item!.port! >= 1 && item!.port! <= 65535 ? item!.port! : 22
      return [{
        id: item?.id?.trim() || `${source}:${alias}:${port}:${index}`,
        alias, hostname: item?.hostname?.trim() || alias,
        user: item?.user?.trim() || null, port, source, hasProxy: item?.hasProxy === true,
      }]
    })
    return { sshAvailable: raw?.sshAvailable === true, hosts }
  } catch (error) {
    if (!isOutdatedNativeError(error)) return { sshAvailable: false, hosts: [] }
    sshIpcUnsupported = true
    return { sshAvailable: false, hosts: [], unsupported: true }
  }
}

export function prepareSshRemotePair(
  input: { target: string; user?: string; port?: number; runId: string; machineId?: string },
  onProgress?: (event: SshPairProgressEvent) => void,
): Promise<SshRemotePairResult> {
  return invokeSshWithProgress("ssh_remote_pair_prepare", input, onProgress)
}

export function activateSshRemotePair(
  input: { runId: string; machineKey: string; machineId?: string; serverUrl?: string },
  onProgress?: (event: SshPairProgressEvent) => void,
): Promise<SshRemotePairResult> {
  const serverUrl = input.serverUrl ?? (
    isLocalServiceEnvironment() && typeof location !== "undefined" ? location.origin : undefined
  )
  return invokeSshWithProgress("ssh_remote_pair_activate", { ...input, serverUrl }, onProgress)
}

export function trackSshEnrollEvent(input: {
  source: MachineSshEnrollTarget
  outcome: "ok" | "error" | "cancelled" | "timeout"
  errorCode?: MachineSshEnrollErrorCode
  durationMs?: number
}): void {
  const durationMs = typeof input.durationMs === "number" && Number.isFinite(input.durationMs)
    ? Math.max(0, Math.round(input.durationMs)) : undefined
  trackAnalyticsEvent({
    kind: "operation", name: MACHINE_SSH_ENROLL_EVENT, surface: "pair_sheet",
    target: input.source, outcome: input.outcome,
    ...(input.errorCode ? { errorCode: input.errorCode } : {}),
    ...(durationMs !== undefined ? { durationMs } : {}),
  })
}

export function useDesktopSshDiscovery(enabled: boolean) {
  return useQuery({
    queryKey: ["community", "desktop-ssh-hosts"],
    enabled, subscribed: enabled, gcTime: 0, retry: false, queryFn: discoverSshHosts,
  })
}

export function resetDesktopSshSupportForTest(): void {
  sshIpcUnsupported = false
}
