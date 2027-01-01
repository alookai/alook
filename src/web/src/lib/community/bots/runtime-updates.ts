"use client"

import * as m from "#paraglide/messages"
import { useCallback } from "react"
import { queryOptions, useQueryClient } from "@tanstack/react-query"
import {
  hasNewerSemver,
  isPresenceOnline,
  parseSemver,
  RUNTIME_UPDATE_CAPABILITY,
  RuntimeLatestVersionsResponseSchema,
  type CommunityMachineRuntime,
  type RuntimeInstallMethod,
  type RuntimeLatestVersionsResponse,
} from "@alook/shared"
import { toast } from "sonner"
import { getErrorMessage, isOwnerSignCancelled, type FeatureErrorMap } from "@/lib/api/client"
import { webSdk } from "@/lib/alook-sdk"
import { withOwnerSign } from "@/lib/owner-auth/egress-stub"
import { communityRequestOptions } from "@/lib/community/account-cache-lifecycle"
import { getCommunityDbRegistry } from "@/lib/community-db/collections"
import { captureCommunityLiveSnapshotToken } from "@/lib/community-db/sync"
import { communityKeys } from "@/lib/query-keys"
import type { MachineSummary } from "./machines"
import { runtimeLabel } from "./runtime-label"

const INSTALL_LABEL_GETTERS: Partial<Record<RuntimeInstallMethod, () => string>> = {
  npm: m.community_bots_runtime_install_npm,
  pnpm: m.community_bots_runtime_install_pnpm,
  brew: m.community_bots_runtime_install_brew,
  native: m.community_bots_runtime_install_native,
  app_managed: m.community_machines_runtime_app_managed,
}

const MANUAL_BREW_COMMANDS: Readonly<Record<string, string>> = {
  claude: "brew upgrade --cask claude-code",
  "codex-cli": "brew upgrade codex",
  devin: "brew upgrade --cask devin-cli",
  opencode: "brew upgrade opencode",
}

const MANUAL_NPM_COMMANDS: Readonly<Record<string, string>> = {
  claude: "npm install -g @anthropic-ai/claude-code@latest",
  "codex-cli": "npm install -g @openai/codex@latest",
  opencode: "npm install -g opencode-ai@latest",
  pi: "npm install -g @earendil-works/pi-coding-agent@latest",
  grok: "npm install -g @xai-official/grok@latest",
}

const MANUAL_SELF_COMMANDS: Readonly<Record<string, string>> = {
  agy: "agy update",
  cursor: "cursor-agent update",
  devin: "devin update",
}

export interface MachineWithOptionalCapabilities extends MachineSummary {
  readonly capabilities?: readonly string[]
}

export interface RuntimeUpdateTarget {
  readonly machineId: string
  readonly runtimeId: string
}

export function formatInstallMethodLabel(method: RuntimeInstallMethod | null | undefined): string | null {
  const getter = method ? INSTALL_LABEL_GETTERS[method] : undefined
  return getter ? getter() : null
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
  if (installMethod === "app_managed") return null
  if (installMethod === "brew" && MANUAL_BREW_COMMANDS[runtimeId]) {
    return MANUAL_BREW_COMMANDS[runtimeId]
  }
  return MANUAL_NPM_COMMANDS[runtimeId] ?? MANUAL_SELF_COMMANDS[runtimeId] ?? null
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

export function getUpgradableRuntimeIds(
  machine: MachineWithOptionalCapabilities,
  latestVersions?: Readonly<Record<string, string | null>>,
): string[] {
  if (!isPresenceOnline(machine.status) || !latestVersions) return []
  return (machine.availableRuntimes ?? [])
    .filter(
      (runtime) =>
        canTriggerOneClickRuntimeUpdate(runtime, {
          machineOnline: true,
          capabilities: machine.capabilities,
        }) && hasNewerSemver(runtime.version, latestVersions[runtime.id]),
    )
    .map((runtime) => runtime.id)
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
        await webSdk.machines.getLatestRuntimeVersions(opts),
      )
      return parsed.success ? parsed.data : { versions: {}, fetchedAt: new Date().toISOString() }
    },
    staleTime: 20 * 60_000,
    refetchOnWindowFocus: false,
    retry: 1,
  })

const RUNTIME_UPDATE_ERROR_MAP: FeatureErrorMap = {
  daemon_upgrade_required: () => m.community_machines_err_daemon_upgrade(),
  machine_offline: () => m.community_machines_err_offline(),
  runtime_not_found: () => m.community_machines_err_runtime_not_found(),
  runtime_update_unsupported: () => m.community_machines_err_runtime_update_unsupported(),
  unsupported_runtime: () => m.community_machines_err_unsupported_runtime(),
}

export function useTriggerRuntimeUpdate() {
  const client = useQueryClient()

  const postRuntimeUpdate = useCallback(async (machineId: string, runtimeId: string) => {
    const opts = getCommunityDbRegistry(client)
      ? communityRequestOptions(client, captureCommunityLiveSnapshotToken(client))
      : {}
    await webSdk.machines.updateRuntime(
      machineId,
      runtimeId,
      withOwnerSign(opts, {
        kind: "control", scope: "machine:update", machineId,
        payload: { type: "machine:update_runtime", machineId, runtimeId },
      }),
    )
  }, [client])

  const triggerUpdate = useCallback(async (input: RuntimeUpdateTarget): Promise<boolean> => {
    try {
      await postRuntimeUpdate(input.machineId, input.runtimeId)
      toast.success(
        m.community_bots_runtime_update_requested({ runtime: runtimeLabel(input.runtimeId) }),
      )
      void client.invalidateQueries({ queryKey: communityKeys.machines(), exact: true })
      return true
    } catch (error) {
      if (isOwnerSignCancelled(error)) return false
      toast.error(
        getErrorMessage(error, m.community_bots_runtime_update_start_failed(), RUNTIME_UPDATE_ERROR_MAP),
      )
      return false
    }
  }, [client, postRuntimeUpdate])

  const triggerMachineUpdates = useCallback(async (machineId: string, runtimeIds: readonly string[]): Promise<boolean> => {
    if (runtimeIds.length === 0) return false
    if (runtimeIds.length === 1) return triggerUpdate({ machineId, runtimeId: runtimeIds[0]! })
    const results = await Promise.allSettled(runtimeIds.map((runtimeId) => postRuntimeUpdate(machineId, runtimeId)))
    const succeeded = results.filter((result) => result.status === "fulfilled").length
    const failures = results.filter((result): result is PromiseRejectedResult => result.status === "rejected")
    const nonCancelledFailure = failures.find((result) => !isOwnerSignCancelled(result.reason))
    if (succeeded > 0) void client.invalidateQueries({ queryKey: communityKeys.machines(), exact: true })
    if (failures.length === 0) {
      toast.success(m.community_bots_runtime_update_batch_requested({ count: succeeded }))
      return true
    }
    if (!nonCancelledFailure) return succeeded > 0
    if (succeeded > 0) {
      toast.error(
        m.community_bots_runtime_update_batch_partial({
          succeeded,
          total: runtimeIds.length,
          failed: runtimeIds.length - succeeded,
        }),
      )
      return false
    }
    toast.error(
      getErrorMessage(
        nonCancelledFailure.reason,
        m.community_bots_runtime_update_batch_failed(),
      ),
    )
    return false
  }, [client, postRuntimeUpdate, triggerUpdate])

  return { triggerUpdate, triggerMachineUpdates }
}
