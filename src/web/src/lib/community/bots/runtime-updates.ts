"use client"

import { useCallback } from "react"
import { queryOptions, useQueryClient } from "@tanstack/react-query"
import {
  isPresenceOnline,
  parseSemver,
  RUNTIME_UPDATE_CAPABILITY,
  RuntimeLatestVersionsResponseSchema,
  type CommunityMachineRuntime,
  type RuntimeInstallMethod,
  type RuntimeLatestVersionsResponse,
} from "@alook/shared"
import { toast } from "sonner"
import { apiFetch, getErrorMessage } from "@/lib/api/client"
import { communityRequestOptions } from "@/lib/community/account-cache-lifecycle"
import { getCommunityDbRegistry } from "@/lib/community-db/collections"
import { captureCommunityLiveSnapshotToken } from "@/lib/community-db/sync"
import { communityKeys } from "@/lib/query-keys"
import type { MachineSummary } from "./machines"
import { runtimeLabel } from "./runtime-label"

const INSTALL_LABELS: Partial<Record<RuntimeInstallMethod, string>> = {
  npm: "Installed via npm",
  pnpm: "Installed via pnpm",
  brew: "Installed via Homebrew",
  native: "Installed natively",
  app_managed: "Managed by its desktop app",
}

const MANUAL_BREW_COMMANDS: Readonly<Record<string, string>> = {
  claude: "brew upgrade --cask claude-code",
  "codex-cli": "brew upgrade codex",
  opencode: "brew upgrade opencode",
}

const MANUAL_NPM_COMMANDS: Readonly<Record<string, string>> = {
  claude: "npm install -g @anthropic-ai/claude-code@latest",
  "codex-cli": "npm install -g @openai/codex@latest",
  opencode: "npm install -g opencode-ai@latest",
  pi: "npm install -g @earendil-works/pi-coding-agent@latest",
}

export interface MachineWithOptionalCapabilities extends MachineSummary {
  readonly capabilities?: readonly string[]
}

export interface RuntimeUpdateTarget {
  readonly machineId: string
  readonly runtimeId: string
}

export function formatInstallMethodLabel(method: RuntimeInstallMethod | null | undefined): string | null {
  return method ? (INSTALL_LABELS[method] ?? null) : null
}

export function formatRuntimeVersion(version: string | null | undefined): string | null {
  const trimmed = version?.trim()
  if (!trimmed) return null
  const parsed = parseSemver(trimmed)
  if (parsed) {
    const base = `v${parsed.major}.${parsed.minor}.${parsed.patch}`
    return parsed.prerelease.length > 0 ? `${base}-${parsed.prerelease.join(".")}` : base
  }
  return /^v\d/i.test(trimmed) ? `v${trimmed.slice(1)}` : /^\d/.test(trimmed) ? `v${trimmed}` : trimmed
}

export function getManualRuntimeUpdateCommand(
  runtimeId: string,
  installMethod: RuntimeInstallMethod | null | undefined,
): string | null {
  if (installMethod === "brew" && MANUAL_BREW_COMMANDS[runtimeId]) {
    return MANUAL_BREW_COMMANDS[runtimeId]
  }
  return MANUAL_NPM_COMMANDS[runtimeId] ?? null
}

export function canTriggerOneClickRuntimeUpdate(
  runtime: CommunityMachineRuntime,
  opts: { readonly machineOnline: boolean; readonly capabilities?: readonly string[] },
): boolean {
  return (
    opts.machineOnline
    && runtime.status !== "unhealthy"
    && runtime.updateCapability === "supported"
    && (opts.capabilities === undefined || opts.capabilities.includes(RUNTIME_UPDATE_CAPABILITY))
  )
}

export function canShowManualRuntimeUpdate(
  runtime: CommunityMachineRuntime,
  opts: { readonly machineOnline: boolean },
): boolean {
  return (
    opts.machineOnline
    && runtime.status !== "unhealthy"
    && runtime.updateCapability === "manual"
    && getManualRuntimeUpdateCommand(runtime.id, runtime.installMethod) !== null
  )
}

export function hasOnlineMachineWithRuntimes(machines: readonly MachineWithOptionalCapabilities[]): boolean {
  return machines.some(
    (machine) =>
      isPresenceOnline(machine.status)
      && (machine.availableRuntimes?.some(
        (runtime) =>
          canTriggerOneClickRuntimeUpdate(runtime, { machineOnline: true, capabilities: machine.capabilities })
          || canShowManualRuntimeUpdate(runtime, { machineOnline: true }),
      ) ?? false),
  )
}

export const latestRuntimeVersionsOptions = () =>
  queryOptions<RuntimeLatestVersionsResponse>({
    queryKey: communityKeys.runtimeLatestVersions(),
    queryFn: async ({ client, signal }) => {
      const opts = getCommunityDbRegistry(client)
        ? communityRequestOptions(client, captureCommunityLiveSnapshotToken(client), signal)
        : { signal }
      const parsed = RuntimeLatestVersionsResponseSchema.safeParse(
        await apiFetch<unknown>("/api/community/runtimes/latest-versions", opts),
      )
      return parsed.success ? parsed.data : { versions: {}, fetchedAt: new Date().toISOString() }
    },
    staleTime: 20 * 60_000,
    refetchOnWindowFocus: false,
    retry: 1,
  })

export function useTriggerRuntimeUpdate() {
  const client = useQueryClient()

  const triggerUpdate = useCallback(async (input: RuntimeUpdateTarget): Promise<boolean> => {
    try {
      const opts = getCommunityDbRegistry(client)
        ? communityRequestOptions(client, captureCommunityLiveSnapshotToken(client))
        : {}
      await apiFetch<{ readonly dispatched?: boolean }>(
        `/api/community/machines/${encodeURIComponent(input.machineId)}/runtimes/${encodeURIComponent(input.runtimeId)}/update`,
        { ...opts, method: "POST" },
      )
      toast.success(`Update requested for ${runtimeLabel(input.runtimeId)} — version refreshes once installed.`)
      void client.invalidateQueries({ queryKey: communityKeys.machines(), exact: true })
      return true
    } catch (error) {
      toast.error(getErrorMessage(error, "Couldn’t start the update — check this machine is online and try again."))
      return false
    }
  }, [client])

  return { triggerUpdate }
}
