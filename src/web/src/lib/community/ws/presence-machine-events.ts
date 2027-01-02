import { appendBotAuditEvent, type AuditEvent } from "@/hooks/community/use-bot-audit-log"
import { pruneBotTasksForRemovedBots } from "@/lib/community/bots/bot-cache-lifecycle"
import {
  deriveBotRuntimeState,
  filterLiveBotClones,
  isOwnedBotRuntimeOnline,
  isSyntheticCloneId,
  runtimeSuppressesBotActivity,
  type ChannelAccessScopes,
} from "@/lib/community/bots/bot-activity-status"
import { clearTypingIndicatorForUser } from "@/lib/community/messages/typing"
import { getCommunityRuntime } from "@/stores/community/runtime"
import { getCommunityDbRegistry } from "@/lib/community-db/collections"
import type { BotsResourceResponse } from "@/lib/community/bots/bots"
import {
  captureMachinesPublication,
  machineObservationsOptions,
  publishMachines,
  replaceMachines,
  type MachineBackendQuota,
  type MachineObservations,
  type MachinesResponse,
} from "@/lib/community/bots/machines"
import { assertCommunityLiveSnapshotTokenCurrent } from "@/lib/community-db/sync"
import {
  type OwnedBotRuntimeEntry,
  type RuntimeModelDiscoveryResult,
  type CommunityBotAuditEvent,
  type CommunityBotContextUsage,
  type CommunityBotRuntimeSnapshot,
  type CommunityBotRuntimeUpdate,
  type CommunityBotTaskUpdate,
  type CommunityMachineCreated,
  type CommunityMachineQuotaUpdated,
  type CommunityMachineRemoved,
  type CommunityMachineStatus,
  type CommunityMachineUpdated,
  isDesktop,
  type CommunityPresenceSnapshot,
  type CommunityPresenceUpdate,
  type CommunityWsEvent,
} from "@alook/shared"
import { communityKeys } from "@/lib/query-keys"
import { getAccountProtectionEnabled } from "@/lib/owner-auth/egress-stub"
import { getCachedOwnerSecurityServer } from "@/hooks/community/use-owner-security-inventory"
import { hasVisibleBotServerCache, isViewerOwnedBotId } from "@/lib/community/bots/bot-cache-lifecycle"
import { scheduleBotTaskDetailNewestRefresh } from "./bot-task-detail-refresh"
import { finishBotSteerAck, observeTaskDetailSteerSignal } from "@/lib/community/analytics/bot-interaction-spans"
import { handleDesktopOnboardingAuditError } from "@/lib/community/desktop-onboarding-bridge"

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
      !runtime.ws.get().botActivityById.has(event.userId)
      && getCommunityDbRegistry(queryClient)?.collections.profiles.get(event.userId)?.kind === "bot"
    ) {
      runtime.ws.actions.setBotActivity(event.userId, null, null)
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
  const offlineBotIds: string[] = []
  const botActivityById = runtime.ws.get().botActivityById
  for (const userId of presenceCoveredUserIds) {
    if (userId !== viewerId && !onlineSet.has(userId)) {
      presencePatches.push([userId, "offline"])
      clearTypingIndicatorForUser(queryClient, userId)
      if (
        botActivityById.has(userId)
        || registry?.collections.profiles.get(userId)?.kind === "bot"
      ) {
        offlineBotIds.push(userId)
      }
    }
  }
  if (presencePatches.length > 0) runtime.ws.actions.setPresenceBatch(presencePatches)
  if (event.botStatuses !== undefined) {
    const extraCleared: string[] = [...offlineBotIds]
    if (event.scope === "server" && event.serverId && registry) {
      const presentStatusIds = new Set(event.botStatuses.map((s) => s.userId))
      const friendships = [...registry.collections.friendships.values()]
      const blockedIds = new Set(friendships.filter((r) => r.kind === "blocked").map((r) => r.userId))
      const acceptedIds = new Set(
        friendships.filter((r) => r.kind === "accepted" && !blockedIds.has(r.userId)).map((r) => r.userId),
      )
      for (const id of presenceCoveredUserIds) {
        if (
          id === viewerId
          || presentStatusIds.has(id)
          || acceptedIds.has(id)
          || isViewerOwnedBotId(registry, id, viewerId)
        ) continue
        const isBotOrActive = botActivityById.has(id)
          || registry.collections.profiles.get(id)?.kind === "bot"
        if (isBotOrActive && !hasVisibleBotServerCache(registry, id, event.serverId)) {
          extraCleared.push(id)
        }
      }
    }
    const covered = extraCleared.length > 0
      ? new Set([...(event.scopeUserIds ?? []), ...extraCleared])
      : (event.scopeUserIds ?? [])
    runtime.ws.actions.applyBotActivitySnapshot(covered, event.botStatuses)
  } else if (offlineBotIds.length > 0) {
    runtime.ws.actions.applyBotActivitySnapshot(offlineBotIds, [])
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

function isOwnedMainBotWorking(
  entry: OwnedBotRuntimeEntry | undefined,
  scopes: ChannelAccessScopes,
): boolean {
  if (!entry) return false
  const mainOnly = entry.clones?.length ? { ...entry, clones: [] } : entry
  return deriveBotRuntimeState(null, null, mainOnly, true, scopes).isWorking
}

function syncOwnedBotRuntimeSideEffects(
  queryClient: PresenceMachineEventContext["queryClient"],
  bots: readonly OwnedBotRuntimeEntry[],
  removedBotIds: readonly string[],
  prevRuntimeById: ReadonlyMap<string, OwnedBotRuntimeEntry>,
) {
  const scopes = getCommunityRuntime(queryClient).ws.get().channelAccessScopes
  for (const entry of bots) {
    const prev = prevRuntimeById.get(entry.botId)
    const online = isOwnedBotRuntimeOnline(entry)
    if (!online) {
      finishBotSteerAck(entry.botId, { outcome: "error", errorCode: "bot_offline" })
      observeTaskDetailSteerSignal(queryClient, { kind: "offline", botId: entry.botId })
    } else {
      const mainBecameWorking = Boolean(prev)
        && !isOwnedMainBotWorking(prev, scopes)
        && isOwnedMainBotWorking(entry, scopes)
      const prevClones = new Map(
        filterLiveBotClones(prev?.clones ?? [], scopes).map((clone) => [clone.id, clone.status] as const),
      )
      const newlyWorkingChannels = new Set<string>()
      for (const clone of filterLiveBotClones(entry.clones ?? [], scopes)) {
        if (
          clone.status === "working"
          && !isSyntheticCloneId(clone.id)
          && prevClones.get(clone.id) !== "working"
        ) {
          newlyWorkingChannels.add(clone.id)
        }
      }
      if (mainBecameWorking || newlyWorkingChannels.size > 0) {
        observeTaskDetailSteerSignal(queryClient, {
          kind: "working",
          botId: entry.botId,
          becameWorking: mainBecameWorking,
          ...(newlyWorkingChannels.size > 0 ? { workingChannelIds: newlyWorkingChannels } : {}),
        })
      }
    }
    const becameIdle = Boolean(prev)
      && !runtimeSuppressesBotActivity(prev, false, scopes)
      && runtimeSuppressesBotActivity(entry, false, scopes)
    if (!online || becameIdle) {
      clearTypingIndicatorForUser(queryClient, entry.botId)
    } else if (prev?.state === "working" && entry.state === "idle") {
      const activeCloneChannelIds = new Set<string>()
      for (const clone of filterLiveBotClones(entry.clones, scopes)) {
        if (clone.status === "working" && !isSyntheticCloneId(clone.id)) {
          activeCloneChannelIds.add(clone.id)
        }
      }
      clearTypingIndicatorForUser(queryClient, entry.botId, activeCloneChannelIds)
    }
  }
  for (const botId of removedBotIds) clearTypingIndicatorForUser(queryClient, botId)

  const invalidateActive = (queryKey: readonly unknown[], exact = false) => {
    void queryClient.invalidateQueries({ queryKey, ...(exact ? { exact: true } : {}), refetchType: "active" })
  }
  const cachedBots = queryClient.getQueryData<BotsResourceResponse>(communityKeys.bots())?.bots
  const hasUnknownOrReactivated = cachedBots !== undefined && bots.some((entry) => {
    const cached = cachedBots.find((bot) => bot.id === entry.botId)
    return !cached || (cached.isActive === false && entry.online === true)
  })
  if (hasUnknownOrReactivated || removedBotIds.length > 0) invalidateActive(communityKeys.bots(), true)
  if (removedBotIds.length > 0) {
    pruneBotTasksForRemovedBots(queryClient, removedBotIds)
    invalidateActive(communityKeys.botTasks(), true)
    invalidateActive(communityKeys.friends())
    invalidateActive(communityKeys.dms(), true)
    for (const botId of removedBotIds) invalidateActive(communityKeys.profile(botId))
  }
}

export function handleBotAuditEvent(
  event: CommunityBotAuditEvent,
  { queryClient }: PresenceMachineEventContext,
) {
  const row: AuditEvent = {
    id: event.id, kind: event.kind, payload: event.payload,
    sessionId: event.sessionId ?? null, launchId: event.launchId ?? null, createdAt: event.createdAt,
  }
  appendBotAuditEvent(queryClient, event.botId, row)
  if (event.kind === "session_reset" || event.kind === "nap") {
    queryClient.setQueryData<BotsResourceResponse>(communityKeys.bots(), (current) => {
      if (!current) return current
      let changed = false
      const bots = current.bots.map((bot) => {
        if (bot.id !== event.botId) return bot
        if (bot.lastRefreshContextAt && bot.lastRefreshContextAt >= event.createdAt) return bot
        changed = true
        return { ...bot, lastRefreshContextAt: event.createdAt }
      })
      return changed ? { ...current, bots } : current
    })
  }
  if (event.kind === "error") {
    handleDesktopOnboardingAuditError(event.botId, event.payload)
  }
}

export function handleBotRuntimeSnapshot(
  event: CommunityBotRuntimeSnapshot,
  { queryClient }: PresenceMachineEventContext,
) {
  const ws = getCommunityRuntime(queryClient).ws
  const prevRuntimeById = ws.get().botRuntimeById
  const droppedBotIds = ws.actions.applyBotRuntimeSnapshot(event.bots)
  syncOwnedBotRuntimeSideEffects(queryClient, event.bots, droppedBotIds, prevRuntimeById)
}

export function handleBotRuntimeUpdate(
  event: CommunityBotRuntimeUpdate,
  { queryClient }: PresenceMachineEventContext,
) {
  const ws = getCommunityRuntime(queryClient).ws
  const prevRuntimeById = ws.get().botRuntimeById
  ws.actions.applyBotRuntimeUpdate(event.bots, event.removedBotIds)
  syncOwnedBotRuntimeSideEffects(queryClient, event.bots, event.removedBotIds ?? [], prevRuntimeById)
}

export function handleBotContextUsage(event: CommunityBotContextUsage, { queryClient }: PresenceMachineEventContext) {
  getCommunityRuntime(queryClient).ws.actions.applyBotContextUsage(event.bots, event.snapshot)
}

export function handleBotTaskUpdate(event: CommunityBotTaskUpdate, { queryClient }: PresenceMachineEventContext) {
  getCommunityRuntime(queryClient).ws.actions.setHasBotTasks(true)
  if (event.state === "sync") return
  void queryClient.invalidateQueries({ queryKey: communityKeys.botTasks(), exact: true, refetchType: "active" })
  scheduleBotTaskDetailNewestRefresh(queryClient, event.messageId, {
    allowNotFoundRecovery: event.state === "running" || event.state === "blocked",
    steerAck: true,
  })
  void queryClient.invalidateQueries({ queryKey: communityKeys.botMarks(event.botId), exact: true, refetchType: "active" })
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
      const existing = prev.machines[idx]!
      const keepLiveStatus =
        event.machine.status === "offline"
        && typeof existing.lastSeenAt === "string"
        && (event.machine.lastSeenAt === null
          || (existing.status === "online" && existing.lastSeenAt >= event.machine.lastSeenAt)
          || existing.lastSeenAt > event.machine.lastSeenAt)
      const next = prev.machines.slice()
      const preservedOwnerSecurity = existing.ownerSecurity !== undefined
        ? { ownerSecurity: existing.ownerSecurity }
        : {}
      next[idx] = keepLiveStatus
        ? {
            ...event.machine,
            ...preservedOwnerSecurity,
            status: existing.status ?? event.machine.status,
            lastSeenAt: existing.lastSeenAt ?? event.machine.lastSeenAt,
            ...(existing.availableRuntimes?.length && !event.machine.availableRuntimes.length
              ? { availableRuntimes: existing.availableRuntimes }
              : {}),
          }
        : { ...event.machine, ...preservedOwnerSecurity }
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
  await publishMachines(queryClient, captureMachinesPublication(queryClient),
    (prev) =>
      prev
        ? replaceMachines(prev, prev.machines.map((m) =>
            m.id === event.machineId
              ? { ...m, lastSeenAt: event.lastSeenAt, status: event.status }
              : m,
          ))
        : prev,
  )
}

export async function handleMachineUpdated(
  event: CommunityMachineUpdated,
  { queryClient, onMachineOnline }: PresenceMachineEventContext,
) {
  const original = captureMachinesPublication(queryClient)
  let becameOnline = false
  let versionChanged = false
  let runtimesChanged = false
  let prevOwnerSigEnforced = false
  let prevPinnedRootKeyId: string | undefined
  const published = await publishMachines(queryClient, original,
    (prev) => {
      const prevMachine = prev?.machines.find((machine) => machine.id === event.machine.id)
      becameOnline = event.machine.status === "online" && prevMachine?.status !== "online"
      versionChanged = Boolean(prevMachine && prevMachine.daemonVersion !== event.machine.daemonVersion)
      runtimesChanged = Boolean(
        prevMachine
        && JSON.stringify(prevMachine.availableRuntimes ?? [])
          !== JSON.stringify(event.machine.availableRuntimes ?? []),
      )
      prevOwnerSigEnforced = prevMachine?.ownerSecurity?.ownerSigEnforced === true
      prevPinnedRootKeyId = prevMachine?.ownerSecurity?.pinnedRootKeyId
      if (!prev) return { machines: [event.machine], complete: false }
      const idx = prev.machines.findIndex((m) => m.id === event.machine.id)
      if (idx === -1) return replaceMachines(prev, [event.machine, ...prev.machines])
      const next: MachinesResponse["machines"] = prev.machines.slice()
      const existing = prev.machines[idx]!
      next[idx] = existing.ownerSecurity !== undefined
        ? { ...event.machine, ownerSecurity: existing.ownerSecurity }
        : event.machine
      return replaceMachines(prev, next)
    },
  )
  if (!published) return
  assertCommunityLiveSnapshotTokenCurrent(queryClient, original.token, undefined)
  if (queryClient.getQueryCache().get(original.query.queryHash) !== original.query) return
  if (becameOnline) onMachineOnline?.()
  const current = queryClient.getQueryData<MachinesResponse>(original.query.queryKey)
  const cachedRootKeyId = getCachedOwnerSecurityServer(queryClient)?.inventory?.rootKeyId?.trim() || null
  const pinnedRootMismatchOrMetadataUpdate =
    Boolean(cachedRootKeyId && prevPinnedRootKeyId !== cachedRootKeyId)
    || (!becameOnline && !versionChanged && !runtimesChanged)
  const needsOwnerSecurityRefresh =
    getAccountProtectionEnabled() === true
    && (((becameOnline || versionChanged) && !prevOwnerSigEnforced) || pinnedRootMismatchOrMetadataUpdate)
  if (needsOwnerSecurityRefresh || current?.complete === false || current?.observed === false) {
    void queryClient.invalidateQueries({ queryKey: communityKeys.machines(), exact: true, refetchType: "active" })
  }
}

export async function handleMachineRemoved(
  event: CommunityMachineRemoved,
  { queryClient }: PresenceMachineEventContext,
) {
  queryClient.removeQueries({ queryKey: communityKeys.machineAccounts(event.machineId), exact: true })
  await publishMachines(queryClient, captureMachinesPublication(queryClient),
    (prev) =>
      prev ? replaceMachines(prev, prev.machines.filter((m) => m.id !== event.machineId)) : prev,
  )
  void queryClient.invalidateQueries({ queryKey: communityKeys.bots(), exact: true, refetchType: "active" })
  if (isDesktop()) {
    const daemon = await import("@/lib/community/desktop-local-daemon").catch(() => null)
    if (daemon?.isDesktopLocalDaemonSupported()) {
      const accountId = getCommunityDbRegistry(queryClient)?.accountId
      const localOwned = await daemon.findOwnedLocalMachine(event.machineId, accountId).catch(() => null)
      if (localOwned) {
        void daemon.cleanupDeletedLocalMachine(event.machineId)
      }
    }
  }
}

export function handleMachineQuotaUpdated(
  event: CommunityMachineQuotaUpdated,
  { queryClient }: PresenceMachineEventContext,
) {
  queryClient.setQueryData<MachineObservations>(
    machineObservationsOptions().queryKey,
    (prev) => {
      if (!prev) return prev
      const existingRow = prev.quotas.find((row) => row.machineId === event.machineId)
      const existingEntry = existingRow?.quota.find(
        (entry) => entry.scope.agentBackendId === event.quota.agentBackendId,
      )
      const obs = event.quota.observation
      const snapshot: MachineBackendQuota["snapshot"] = obs.status === "available"
        ? {
            status: "available",
            observedAt: event.observedAt,
            ...(obs.planName !== undefined ? { planName: obs.planName } : {}),
            limits: obs.limits,
          }
        : existingEntry && (existingEntry.snapshot.status === "available" || existingEntry.snapshot.status === "stale")
          ? { ...existingEntry.snapshot, status: "stale" }
          : { status: "error", code: obs.code }
      const nextEntry: MachineBackendQuota = {
        scope: { kind: "machine_backend", machineId: event.machineId, agentBackendId: event.quota.agentBackendId },
        capability: "supported",
        runtimeState: existingEntry?.runtimeState ?? "healthy",
        snapshot,
        ...(existingEntry?.dailyHistory ? { dailyHistory: existingEntry.dailyHistory } : {}),
      }
      const nextQuotas = existingRow
        ? prev.quotas.map((row) => row.machineId !== event.machineId ? row : {
            ...row,
            quota: existingEntry
              ? row.quota.map((entry) => entry.scope.agentBackendId === event.quota.agentBackendId ? nextEntry : entry)
              : [...row.quota, nextEntry],
          })
        : [...prev.quotas, { machineId: event.machineId, quota: [nextEntry] }]
      return { ...prev, quotas: nextQuotas }
    },
  )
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
