import { appendBotAuditEvent, type AuditEvent } from "@/hooks/community/use-bot-audit-log"
import { clearTypingIndicatorForUser } from "@/lib/community/messages/typing"
import { getCommunityRuntime } from "@/stores/community/runtime"
import { getCommunityDbRegistry } from "@/lib/community-db/collections"
import type { BotsResourceResponse } from "@/lib/community/bots/bots"
import { replaceMachines, type MachinesResponse } from "@/lib/community/bots/machines"
import { captureMachinesPublication, publishMachines } from "@/lib/community/bots/machines"
import {
  applyRuntimeUpdateStatusEvent,
  clearInFlightRuntimeUpdatesForMachine,
  clearRuntimeUpdatesForMachine,
  reconcileRuntimeUpdatesFromMachine,
} from "@/lib/community/bots/runtime-updates"
import { assertCommunityLiveSnapshotTokenCurrent } from "@/lib/community-db/sync"
import {
  isPresenceOnline,
  type RuntimeModelDiscoveryResult,
  type CommunityBotAuditEvent,
  type CommunityBotClonesUpdate,
  type CommunityMachineCreated,
  type CommunityMachineRemoved,
  type CommunityMachineStatus,
  type CommunityMachineUpdated,
  type CommunityPresenceSnapshot,
  type CommunityPresenceUpdate,
  type CommunityRuntimeUpdateStatus,
  type CommunityWsEvent,
} from "@alook/shared"
import { communityKeys } from "@/lib/query-keys"

import type { PresenceMachineEventContext } from "@/lib/community/ws/handler-context"

export type RuntimeModelsState = { requestId: string; transport?: "http" } & (
  | { status: "pending" | "cancelled" }
  | RuntimeModelDiscoveryResult
)

export function handlePresenceUpdate(
  event: CommunityPresenceUpdate,
  { queryClient }: PresenceMachineEventContext,
) {
  const runtime = getCommunityRuntime(queryClient)
  runtime.ws.actions.setPresence(
    event.userId,
    event.online ? "online" : "offline",
  )
  if (!event.online) {
    clearTypingIndicatorForUser(queryClient, event.userId)
    if (
      runtime.ws.get().botActivityById.has(event.userId)
      || runtime.ws.get().botClonesById.has(event.userId)
      || getCommunityDbRegistry(queryClient)?.collections.profiles.get(event.userId)?.kind === "bot"
    ) {
      runtime.ws.actions.setBotActivity(event.userId, null, null)
      runtime.ws.actions.setBotClones(event.userId, [])
    }
  }
}

export function handlePresenceSnapshot(
  event: CommunityPresenceSnapshot,
  { queryClient }: PresenceMachineEventContext,
) {
  const runtime = getCommunityRuntime(queryClient)
  const registry = getCommunityDbRegistry(queryClient)
  const viewerId = registry?.accountId ?? runtime.ws.get().profileViewerId
  const onlineSet = new Set(event.onlineUserIds)
  const presenceCoveredUserIds = new Set<string>([...(event.scopeUserIds ?? []), ...event.onlineUserIds])
  if (event.scope === "server" && event.serverId && registry) {
    for (const row of registry.collections.serverMemberships.values()) {
      if (row.serverId === event.serverId) presenceCoveredUserIds.add(row.userId)
    }
  } else if (event.scope === "direct" && registry) {
    for (const row of registry.collections.friendships.values()) {
      if (row.kind === "accepted") presenceCoveredUserIds.add(row.userId)
    }
    const dmChannelIds = new Set<string>()
    for (const row of registry.collections.channels.values()) {
      if (row.type !== "dm" && row.type !== "group_dm") continue
      dmChannelIds.add(row.id)
      for (const id of row.memberPreviewIds ?? []) presenceCoveredUserIds.add(id)
    }
    if (dmChannelIds.size > 0) {
      for (const row of registry.collections.channelMemberships.values()) {
        if (dmChannelIds.has(row.channelId)) presenceCoveredUserIds.add(row.userId)
      }
    }
  }
  const presencePatches: Array<[string, "online" | "offline"]> = event.onlineUserIds.map((userId) => [userId, "online"])
  for (const userId of presenceCoveredUserIds) {
    if (userId !== viewerId && !onlineSet.has(userId)) {
      presencePatches.push([userId, "offline"])
      clearTypingIndicatorForUser(queryClient, userId)
      if (runtime.ws.get().botClonesById.has(userId)) {
        runtime.ws.actions.setBotClones(userId, [])
      }
    }
  }
  if (presencePatches.length > 0) runtime.ws.actions.setPresenceBatch(presencePatches)
  if (event.botStatuses !== undefined) {
    runtime.ws.actions.applyBotActivitySnapshot(event.scopeUserIds ?? [], event.botStatuses)
  }
}

export function handleBotModelChanged(
  event: Extract<CommunityWsEvent, { type: "community:bot.model_changed" }>,
  { queryClient }: PresenceMachineEventContext,
) {
  const queryKey = communityKeys.bots()
  const current = queryClient.getQueryData<BotsResourceResponse>(queryKey)?.bots.find(bot => bot.id === event.botId)
  if (current && current.runtimeConfigRevision > event.runtimeConfigRevision) return
  const filter = { queryKey, exact: true }
  if (queryClient.getQueryState(queryKey)?.fetchStatus === "fetching" && !queryClient.getQueryData(queryKey)) {
    void queryClient.cancelQueries(filter)
  }
  return queryClient.invalidateQueries({ ...filter, refetchType: "active" })
}

export function handleBotAuditEvent(event: CommunityBotAuditEvent, { queryClient }: PresenceMachineEventContext) {
  const row: AuditEvent = {
    id: event.id, kind: event.kind, payload: event.payload,
    sessionId: event.sessionId ?? null, launchId: event.launchId ?? null, createdAt: event.createdAt,
  }
  appendBotAuditEvent(queryClient, event.botId, row)
}

export function handleBotClonesUpdate(event: CommunityBotClonesUpdate, { queryClient }: PresenceMachineEventContext) {
  getCommunityRuntime(queryClient).ws.actions.setBotClones(event.botId, event.clones)
}

export async function handleMachineCreated(
  event: CommunityMachineCreated,
  { queryClient }: PresenceMachineEventContext,
) {
  const original = captureMachinesPublication(queryClient)
  const published = await publishMachines(queryClient, original,
    (prev) => {
      if (!prev) return { machines: [event.machine], complete: false }
      const idx = prev.machines.findIndex((m) => m.id === event.machine.id)
      if (idx === -1) return replaceMachines(prev, [event.machine, ...prev.machines])
      const next = prev.machines.slice()
      next[idx] = event.machine
      return replaceMachines(prev, next)
    },
  )
  if (!published) return
  assertCommunityLiveSnapshotTokenCurrent(queryClient, original.token, undefined)
  if (queryClient.getQueryCache().get(original.query.queryHash) !== original.query) return
  getCommunityRuntime(queryClient).ui.actions.setAcceptedMachinePairing({ tokenId: event.tokenId, machineId: event.machine.id })
  const current = queryClient.getQueryData<MachinesResponse>(original.query.queryKey)
  if (current?.complete === false || current?.observed === false) void queryClient.invalidateQueries({ queryKey: communityKeys.machines(), exact: true })
}

export async function handleMachineStatus(
  event: CommunityMachineStatus,
  { queryClient }: PresenceMachineEventContext,
) {
  const published = await publishMachines(queryClient, captureMachinesPublication(queryClient),
    (prev) =>
      prev
        ? replaceMachines(prev, prev.machines.map((m) =>
            m.id === event.machineId
              ? { ...m, lastSeenAt: event.lastSeenAt, status: event.status }
              : m,
          ))
        : prev,
  )
  if (published && !isPresenceOnline(event.status)) {
    clearInFlightRuntimeUpdatesForMachine(queryClient, event.machineId)
  }
}

export async function handleMachineUpdated(
  event: CommunityMachineUpdated,
  { queryClient, onMachineOnline }: PresenceMachineEventContext,
) {
  const original = captureMachinesPublication(queryClient)
  let becameOnline = false
  const published = await publishMachines(queryClient, original,
    (prev) => {
      becameOnline = event.machine.status === "online" && prev?.machines.find(machine => machine.id === event.machine.id)?.status !== "online"
      if (!prev) return { machines: [event.machine], complete: false }
      const idx = prev.machines.findIndex((m) => m.id === event.machine.id)
      if (idx === -1) return replaceMachines(prev, [event.machine, ...prev.machines])
      const next: MachinesResponse["machines"] = prev.machines.slice()
      next[idx] = event.machine
      return replaceMachines(prev, next)
    },
  )
  if (!published) return
  assertCommunityLiveSnapshotTokenCurrent(queryClient, original.token, undefined)
  if (queryClient.getQueryCache().get(original.query.queryHash) !== original.query) return
  reconcileRuntimeUpdatesFromMachine(queryClient, event.machine)
  if (becameOnline) onMachineOnline?.()
  const current = queryClient.getQueryData<MachinesResponse>(original.query.queryKey)
  if (current?.complete === false || current?.observed === false) void queryClient.invalidateQueries({ queryKey: communityKeys.machines(), exact: true })
}

export async function handleMachineRemoved(
  event: CommunityMachineRemoved,
  { queryClient }: PresenceMachineEventContext,
) {
  clearRuntimeUpdatesForMachine(queryClient, event.machineId)
  await publishMachines(queryClient, captureMachinesPublication(queryClient),
    (prev) =>
      prev ? replaceMachines(prev, prev.machines.filter((m) => m.id !== event.machineId)) : prev,
  )
}

export function handleRuntimeUpdateStatus(
  event: CommunityRuntimeUpdateStatus,
  { queryClient }: PresenceMachineEventContext,
) {
  applyRuntimeUpdateStatusEvent(queryClient, event)
}

export async function handleRuntimeModels(event: Extract<CommunityWsEvent, { type: "community:runtime.models" }>, { queryClient }: PresenceMachineEventContext, transport: "ws" | "http" = "ws") {
  const key = communityKeys.runtimeModels(event.machineId, event.runtimeId)
  const pending = queryClient.getQueryData<RuntimeModelsState>(key)
  if (pending?.status !== "pending" || pending.requestId !== event.requestId || (pending.transport === "http" && transport !== "http")) return
  queryClient.setQueryData<RuntimeModelsState>(key, { requestId: event.requestId, ...event.result })
  if (event.result.status !== "complete") return
  const catalog = event.result.catalog
  await publishMachines(queryClient, captureMachinesPublication(queryClient), (previous) => previous
    ? replaceMachines(previous, previous.machines.map((machine) => machine.id === event.machineId
      ? { ...machine, availableRuntimes: machine.availableRuntimes?.map((runtime) => {
          if (typeof runtime === "string" || runtime.id !== event.runtimeId) return runtime
          const { reasoning: _previousCatalog, ...rest } = runtime
          return catalog ? { ...rest, reasoning: catalog } : rest
        }) }
      : machine))
    : previous,
  )
}
