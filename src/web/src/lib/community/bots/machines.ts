import { visibleRuntimes } from "./runtime-label"
import { communityRequestOptions } from "@/lib/community/account-cache-lifecycle"
import { queryOptions, type QueryClient } from "@tanstack/react-query"
import { CommunityResourceError } from "@/lib/errors"
import { webSdk } from "@/lib/alook-sdk"
import { communityKeys } from "@/lib/query-keys"
import { assertCommunityLiveSnapshotTokenCurrent, captureCommunityLiveSnapshotToken } from "@/lib/community-db/sync"
import {
  isPresenceOnline,
  resolveReasoningEffort,
  validateRuntimeModelFormat,
  type CommunityMachineRuntime,
  CommunityMachineListReadSchema,
  type CommunityMachineIdentityCache,
  type CommunityMachineSummary,
  type DailyQuotaHistoryEntry,
  type MachineCapacitySummary,
  type ProviderQuotaObservation,
  type QuotaLimit,
  type ReasoningEffort,
} from "@alook/shared"

type MachineQuotaSnapshot =
  | { status: "pending" }
  | {
      status: "error"
      code: Extract<ProviderQuotaObservation, { status: "error" }>["code"]
    }
  | {
      status: "available" | "stale"
      observedAt: string
      planName?: string
      limits: QuotaLimit[]
    }

export type MachineBackendQuota = {
  scope: {
    kind: "machine_backend"
    machineId: string
    agentBackendId: string
  }
  capability: "supported" | "unsupported" | "unknown"
  runtimeState: "healthy" | "unhealthy" | "offline"
  snapshot: MachineQuotaSnapshot
  dailyHistory?: DailyQuotaHistoryEntry[]
}

export type MachineSummary = CommunityMachineIdentityCache
  & Partial<
    Pick<CommunityMachineSummary, "status" | "lastSeenAt" | "availableRuntimes" | "lastRuntimeError" | "ownerSecurity">
  >
  & {
    quota?: MachineBackendQuota[]
  }

export type MachineObservations = { machineCapacity?: MachineCapacitySummary; quotas: Array<{ machineId: string; quota: MachineBackendQuota[] }> }

export type MachinesResponse = { machines: MachineSummary[]; machineCapacity?: MachineCapacitySummary; complete: boolean; observed?: boolean; source?: "network" | "rsc" | "restored_idb" }

export const machinesOptions = () => queryOptions<MachinesResponse>({
  queryKey: communityKeys.machines(),
  queryFn: async ({ client, signal }) => {
    const parsed = CommunityMachineListReadSchema.safeParse(
      await webSdk.machines.list(
        "list",
        communityRequestOptions(client, captureCommunityLiveSnapshotToken(client), signal),
      ),
    )
    if (!parsed.success) throw new CommunityResourceError(parsed.error)
    return { ...parsed.data, observed: true, source: "network" as const }
  },
  staleTime: (query) => query.state.data?.complete !== true || query.state.data?.observed !== true ? 0 : 5_000,
})

export function captureMachinesPublication(client: QueryClient) {
  return {
    token: captureCommunityLiveSnapshotToken(client),
    query: client.getQueryCache().build<unknown, Error, unknown>(client, { queryKey: communityKeys.machines() }),
  }
}

export function publishMachines(
  client: QueryClient,
  original: ReturnType<typeof captureMachinesPublication>,
  update: (previous: MachinesResponse | undefined) => MachinesResponse | undefined,
) {
  const cancellation = original.query.cancel({ revert: false })
  return client.getMutationCache().build(client, {
    mutationKey: [...communityKeys.machines(), "publication"],
    scope: { id: "community-machine-publication" },
    networkMode: "always",
    gcTime: 0,
    retry: false,
    mutationFn: async () => {
      await cancellation
      if (original.query.state.fetchStatus !== "idle") await original.query.cancel({ revert: false })
      assertCommunityLiveSnapshotTokenCurrent(client, original.token, undefined)
      if (client.getQueryCache().get(original.query.queryHash) !== original.query) return false
      client.setQueryData<MachinesResponse>(original.query.queryKey, update)
      void client.invalidateQueries({ queryKey: machineObservationsOptions().queryKey, exact: true })
      return true
    },
  }).execute(undefined)
}

export const machineObservationsOptions = () => queryOptions<MachineObservations>({
  queryKey: [...communityKeys.machines(), "observations"],
  queryFn: ({ client, signal }) =>
    webSdk.machines.list<MachineObservations>(
      "observations",
      communityRequestOptions(client, captureCommunityLiveSnapshotToken(client), signal),
    ),
  staleTime: 5_000,
})

export type BotRuntimeOption = Pick<CommunityMachineRuntime, "id" | "reasoning"> & {
  unhealthy: boolean
}

// Persisted caches can contain missing runtimes or bare string entries.
// Keep unhealthy options visible so the picker can explain their disabled state.
export function normalizeRuntimes(machine: MachineSummary | undefined, selectedRuntime?: string): BotRuntimeOption[] {
  const rt = machine?.availableRuntimes ?? []
  const normalized = rt.map((r) =>
    typeof r === "string"
      ? { id: r, unhealthy: false }
      : {
          id: r.id,
          ...(r.reasoning !== undefined ? { reasoning: r.reasoning } : {}),
          unhealthy: r.status === "unhealthy",
        },
  )
  return visibleRuntimes(normalized, selectedRuntime).sort((a, b) => Number(a.unhealthy) - Number(b.unhealthy))
}

export function firstHealthyRuntimeId(options: BotRuntimeOption[]): string {
  return options.find((o) => !o.unhealthy)?.id ?? ""
}

export type LastBotAgentCombo = {
  model?: string | null
  reasoningEffort?: ReasoningEffort | null
}

export type LastBotAgentPreferences = {
  lastRuntime?: string | null
  byRuntime?: Record<string, LastBotAgentCombo>
}

export type ResolvedRuntimeCombo = {
  model: string | null
  reasoningEffort: ReasoningEffort | null
}

const LAST_BOT_AGENT_PREFIX = "community:lastBotAgent:"

export function lastBotAgentStorageKey(accountId: string): string {
  return `${LAST_BOT_AGENT_PREFIX}${encodeURIComponent(accountId)}`
}

const isRecord = (v: unknown): v is Record<string, unknown> => Boolean(v) && typeof v === "object" && !Array.isArray(v)
const cleanToken = (v: unknown): string | null => (typeof v === "string" && v.trim() ? v.trim() : null)

export function readLastBotAgentPreferences(accountId: string): LastBotAgentPreferences {
  if (!accountId || typeof window === "undefined") return {}
  try {
    const parsed = JSON.parse(window.localStorage.getItem(lastBotAgentStorageKey(accountId)) ?? "null") as unknown
    if (!isRecord(parsed)) return {}
    const lastRuntime = cleanToken(parsed.lastRuntime)
    const byRuntime: Record<string, LastBotAgentCombo> = {}
    if (isRecord(parsed.byRuntime)) {
      for (const [id, entry] of Object.entries(parsed.byRuntime)) {
        const cleanId = cleanToken(id)
        if (!cleanId || !isRecord(entry)) continue
        byRuntime[cleanId] = { model: cleanToken(entry.model), reasoningEffort: cleanToken(entry.reasoningEffort) }
      }
    }
    return { ...(lastRuntime ? { lastRuntime } : {}), ...(Object.keys(byRuntime).length ? { byRuntime } : {}) }
  } catch {
    return {}
  }
}

export function saveLastBotAgentSelection(accountId: string, runtimeId: string, combo: LastBotAgentCombo): void {
  const cleanRuntime = cleanToken(runtimeId)
  if (!accountId || !cleanRuntime || typeof window === "undefined") return
  try {
    const byRuntime: Record<string, LastBotAgentCombo> = {
      ...(readLastBotAgentPreferences(accountId).byRuntime ?? {}),
      [cleanRuntime]: { model: cleanToken(combo.model), reasoningEffort: cleanToken(combo.reasoningEffort) },
    }
    const payload: LastBotAgentPreferences = { lastRuntime: cleanRuntime, byRuntime }
    window.localStorage.setItem(lastBotAgentStorageKey(accountId), JSON.stringify(payload))
  } catch {
    // Ignore storage quota or private-mode write failures.
  }
}

export function preferredHealthyRuntimeId(options: BotRuntimeOption[], preferredId?: string | null): string {
  if (preferredId && options.some((o) => o.id === preferredId && !o.unhealthy)) return preferredId
  return firstHealthyRuntimeId(options)
}

export function resolveSavedRuntimeCombo(
  options: BotRuntimeOption[],
  runtimeId: string,
  prefs: LastBotAgentPreferences,
): ResolvedRuntimeCombo {
  const saved = prefs.byRuntime?.[runtimeId]
  if (!saved) return { model: null, reasoningEffort: null }
  const option = options.find((item) => item.id === runtimeId) ?? null
  const catalogIds = option?.reasoning?.models.map((item) => item.id)
  const rawModel = cleanToken(saved.model)
  const model = rawModel && !validateRuntimeModelFormat(runtimeId, rawModel, catalogIds) ? rawModel : null
  const rawEffort = cleanToken(saved.reasoningEffort)
  if (!rawEffort) return { model, reasoningEffort: null }
  const resolution = resolveReasoningEffort(option, model, rawEffort)
  return { model, reasoningEffort: resolution.options.length > 0 && !resolution.supported ? null : rawEffort }
}

export function pickPreferredRuntimeSelection(
  accountId: string,
  options: BotRuntimeOption[],
): { runtime: string } & ResolvedRuntimeCombo {
  const prefs = readLastBotAgentPreferences(accountId)
  const runtime = preferredHealthyRuntimeId(options, prefs.lastRuntime)
  const combo = runtime ? resolveSavedRuntimeCombo(options, runtime, prefs) : { model: null, reasoningEffort: null }
  return { runtime, ...combo }
}

export function selectRuntimeWithSavedCombo(
  accountId: string,
  options: BotRuntimeOption[],
  runtimeId: string,
): ResolvedRuntimeCombo {
  const combo = resolveSavedRuntimeCombo(options, runtimeId, readLastBotAgentPreferences(accountId))
  saveLastBotAgentSelection(accountId, runtimeId, combo)
  return combo
}

export function hasHealthyRuntime(machine: MachineSummary | null | undefined): boolean {
  if (!machine || !Array.isArray(machine.availableRuntimes)) return false
  return normalizeRuntimes(machine).some((rt) => !rt.unhealthy)
}

export function needsAgentOnOnlineMachines(
  machines: readonly MachineSummary[],
  options: { loading?: boolean; unknown?: boolean; error?: boolean } = {},
): boolean {
  if (options.loading || options.unknown || options.error) return false
  const onlineMachines = machines.filter((machine) => isPresenceOnline(machine.status))
  if (onlineMachines.length === 0) return false
  if (onlineMachines.some((machine) => !Array.isArray(machine.availableRuntimes))) return false
  return !onlineMachines.some((machine) => hasHealthyRuntime(machine))
}

export function firstOnlineMachineWithoutHealthyRuntime(
  machines: readonly MachineSummary[],
): MachineSummary | null {
  return (
    machines.find(
      (machine) =>
        isPresenceOnline(machine.status)
        && Array.isArray(machine.availableRuntimes)
        && !hasHealthyRuntime(machine),
    ) ?? null
  )
}

export function replaceMachines(data: MachinesResponse, machines: MachineSummary[]): MachinesResponse {
  return {
    ...data,
    machines,
    ...(data.machineCapacity ? { machineCapacity: {
      ...data.machineCapacity,
      ownedCount: machines.length,
      onlineCount: machines.filter(machine => isPresenceOnline(machine.status)).length,
    } } : {}),
  }
}
