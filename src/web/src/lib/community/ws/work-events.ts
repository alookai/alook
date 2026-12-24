import type { QueryClient } from "@tanstack/react-query"
import {
  WORK_TURN_NONCE_PREFIX,
  type CommunityWorkStream,
  type CommunityWorkThreadUpdated,
  type WorkPendingInput,
  type WorkProjectSummary,
  type WorkQueuedPrompt,
  type WorkSessionUsage,
  type WorkThreadStatus,
  type WorkThreadSummary,
  type WorkTurnTerminalStatus,
} from "@alook/shared"
import { getCommunityDbRegistry } from "@/lib/community-db/collections"
import { retireCommunityChannelReading } from "@/lib/community-db/sync"
import { reconcileFocusedMessageQueries } from "@/lib/community/messages/message-reconcile"
import { clearLastWorkThreadId } from "@/lib/community/navigation/last-work-thread"
import type { MessageWindowData } from "@/lib/community/models/message"
import {
  clearWorkEventClientState,
  deletePersistedTurnsForChannel,
  deleteServerUpdatedAt,
  getLastServerUpdatedAt,
  hasRecordedPersistedTurn,
  markStreamMismatchReconcileOnce,
  recordPersistedTurn,
  recordServerUpdatedAt,
} from "@/lib/community/work/work-event-state"
import {
  clearDesktopOnboardingSetupTurns,
  completeDesktopOnboardingSetupReply,
} from "@/lib/community/desktop-onboarding"
import { registerWorkLifecycleHooks } from "@/lib/community/work/work-lifecycle-hooks"
import {
  clearReportedWorkRuntimeErrors,
  reportWorkAgentRuntimeError,
} from "@/lib/community/work/work-runtime-error-telemetry"
import { clearWorkUndoAction } from "@/lib/community/work/work-undo"
import { communityKeys } from "@/lib/query-keys"
import {
  applyWorkStreamEvent,
  clearWorkLiveTurn,
  finishWorkTurnTelemetry,
  getWorkLiveTurn,
  getWorkPendingTerminalTurns,
  isEmptyLocalTerminalTurn,
  isWorkTurnEnded,
  markWorkLiveTurnCloudSynced,
  patchWorkLiveTurnMeta,
  recordWorkTurnTtft,
  resetWorkStreamStore,
} from "@/stores/community/work-stream"

export type WorkThreadsListData = {
  projects: WorkProjectSummary[]
  threads: WorkThreadSummary[]
}

function resolveExternalSessionId(
  prev: WorkThreadSummary | undefined,
  incoming: WorkThreadSummary,
): Pick<WorkThreadSummary, "externalSessionId"> {
  if (prev && prev.runtime !== incoming.runtime) {
    if (incoming.externalSessionId && incoming.externalSessionId !== prev.externalSessionId) {
      return { externalSessionId: incoming.externalSessionId }
    }
    return { externalSessionId: null }
  }
  if (incoming.externalSessionId) {
    return { externalSessionId: incoming.externalSessionId }
  }
  if (prev?.externalSessionId) {
    return { externalSessionId: prev.externalSessionId }
  }
  if (incoming.externalSessionId !== undefined) {
    return { externalSessionId: incoming.externalSessionId }
  }
  if (prev?.externalSessionId !== undefined) {
    return { externalSessionId: prev.externalSessionId }
  }
  return {}
}

export function isWorkThreadActiveStatus(status: WorkThreadStatus | null | undefined): boolean {
  return status === "running" || status === "waiting_input"
}

function threadSortKey(thread: WorkThreadSummary): string {
  return thread.lastMessageAt ?? thread.updatedAt
}

function sortThreads(threads: readonly WorkThreadSummary[]): WorkThreadSummary[] {
  return [...threads].sort((a, b) => threadSortKey(b).localeCompare(threadSortKey(a)))
}

function arePendingInputsEqual(
  left: WorkPendingInput | null | undefined,
  right: WorkPendingInput | null | undefined,
): boolean {
  if (left === right) return true
  if (!left || !right) return !left && !right
  if (
    left.requestId !== right.requestId
    || left.turnId !== right.turnId
    || left.kind !== right.kind
    || left.title !== right.title
    || left.description !== right.description
    || left.toolName !== right.toolName
    || left.target !== right.target
    || left.allowFreeText !== right.allowFreeText
    || left.createdAt !== right.createdAt
    || left.options.length !== right.options.length
  ) {
    return false
  }
  for (let i = 0; i < left.options.length; i += 1) {
    const a = left.options[i]!
    const b = right.options[i]!
    if (a.id !== b.id || a.label !== b.label || a.description !== b.description || a.style !== b.style) {
      return false
    }
  }
  return true
}

function areQueuedPromptsEqual(
  left: readonly WorkQueuedPrompt[] | undefined,
  right: readonly WorkQueuedPrompt[] | undefined,
): boolean {
  if (left === right) return true
  const a = left ?? []
  const b = right ?? []
  if (a.length !== b.length) return false
  for (let i = 0; i < a.length; i += 1) {
    if (a[i]!.id !== b[i]!.id || a[i]!.content !== b[i]!.content || a[i]!.createdAt !== b[i]!.createdAt) {
      return false
    }
  }
  return true
}

function areUsagesEqual(
  left: WorkSessionUsage | null | undefined,
  right: WorkSessionUsage | null | undefined,
): boolean {
  if (left === right) return true
  if (!left || !right) return !left && !right
  return (
    left.inputTokens === right.inputTokens
    && left.outputTokens === right.outputTokens
    && left.cacheReadTokens === right.cacheReadTokens
    && left.cacheWriteTokens === right.cacheWriteTokens
    && left.contextTokens === right.contextTokens
    && left.contextWindow === right.contextWindow
    && left.contextPercent === right.contextPercent
  )
}

function hasSidebarVisibleThreadChanges(
  prev: WorkThreadSummary,
  next: WorkThreadSummary,
): boolean {
  if (
    prev.status !== next.status
    || prev.title !== next.title
    || prev.activeTurnId !== next.activeTurnId
    || prev.lastError !== next.lastError
    || prev.pinnedAt !== next.pinnedAt
    || prev.archivedAt !== next.archivedAt
    || prev.lastMessageAt !== next.lastMessageAt
    || prev.gitBranch !== next.gitBranch
    || prev.cwd !== next.cwd
    || prev.runtime !== next.runtime
    || prev.model !== next.model
    || prev.effort !== next.effort
    || prev.projectId !== next.projectId
    || prev.machineId !== next.machineId
    || prev.externalSessionId !== next.externalSessionId
  ) {
    return true
  }
  if (!arePendingInputsEqual(prev.pendingInput, next.pendingInput)) {
    return true
  }
  if (!areQueuedPromptsEqual(prev.queuedPrompts, next.queuedPrompts)) {
    return true
  }
  if (!isWorkThreadActiveStatus(next.status) && !areUsagesEqual(prev.lastUsage, next.lastUsage)) {
    return true
  }
  return false
}

function mergeWorkThreadSummary(
  prev: WorkThreadSummary | undefined,
  incoming: WorkThreadSummary,
): WorkThreadSummary {
  const externalSessionPatch = resolveExternalSessionId(prev, incoming)
  if (!isWorkThreadActiveStatus(incoming.status)) {
    return {
      ...incoming,
      ...externalSessionPatch,
      pendingInput: null,
      sessionPhase: undefined,
      subagents: undefined,
      lastUsage: incoming.lastUsage !== undefined ? incoming.lastUsage : (prev?.lastUsage ?? null),
    }
  }
  const sameTurn = Boolean(prev && prev.activeTurnId && prev.activeTurnId === incoming.activeTurnId)
  const live = getWorkLiveTurn(incoming.channelId)
  const sameLiveTurn = Boolean(live && !live.terminal && incoming.activeTurnId && live.turnId === incoming.activeTurnId)
  const pendingInput = incoming.status === "waiting_input"
    ? (incoming.pendingInput !== undefined
        ? incoming.pendingInput
        : (sameTurn && prev?.pendingInput !== undefined
            ? prev.pendingInput
            : (sameLiveTurn ? (live?.pendingInput ?? null) : null)))
    : null
  const liveSessionPhase = live?.sessionPhase && live.sessionPhase !== "reading" ? live.sessionPhase : undefined
  const sessionPhase = incoming.sessionPhase !== undefined
    ? incoming.sessionPhase
    : (sameTurn && prev?.sessionPhase !== undefined
        ? prev.sessionPhase
        : (sameLiveTurn ? liveSessionPhase : undefined))
  const subagents = incoming.subagents !== undefined
    ? incoming.subagents
    : (sameTurn && prev?.subagents !== undefined
        ? prev.subagents
        : (sameLiveTurn ? live?.subagents : undefined))
  const lastUsage = incoming.lastUsage
    ?? (sameTurn ? prev?.lastUsage : undefined)
    ?? (sameLiveTurn ? live?.usage : undefined)
    ?? null
  return {
    ...incoming,
    ...externalSessionPatch,
    pendingInput,
    ...(sessionPhase !== undefined ? { sessionPhase } : {}),
    ...(subagents !== undefined ? { subagents } : {}),
    lastUsage,
  }
}

export function upsertWorkThreadSummary(
  threads: readonly WorkThreadSummary[],
  incoming: WorkThreadSummary,
): WorkThreadSummary[] {
  const prevIndex = threads.findIndex((t) => t.channelId === incoming.channelId)
  const prev = prevIndex >= 0 ? threads[prevIndex] : undefined
  const merged = mergeWorkThreadSummary(prev, incoming)
  if (prev && prevIndex >= 0 && threadSortKey(prev) === threadSortKey(merged)) {
    const next = [...threads]
    next[prevIndex] = merged
    return next
  }
  if (prevIndex >= 0) {
    const next = [...threads]
    next[prevIndex] = merged
    return sortThreads(next)
  }
  return sortThreads([merged, ...threads])
}

export function patchCachedWorkThread(
  queryClient: QueryClient,
  channelId: string,
  updater: (thread: WorkThreadSummary) => WorkThreadSummary,
): void {
  let updated: WorkThreadSummary | null = null
  queryClient.setQueryData<WorkThreadsListData>(communityKeys.workThreads(), (prev) => {
    if (!prev) return prev
    const existing = prev.threads.find((t) => t.channelId === channelId)
    if (!existing) return prev
    const nextThread = updater(existing)
    if (nextThread === existing) return prev
    updated = nextThread
    return { ...prev, threads: upsertWorkThreadSummary(prev.threads, nextThread) }
  })
  if (updated) syncActiveWorkThreadOverlay(queryClient, updated)
}

export function pruneWorkThreadFromCache(queryClient: QueryClient, channelId: string): void {
  clearLastWorkThreadId(channelId)
  deleteServerUpdatedAt(queryClient, channelId)
  deletePersistedTurnsForChannel(queryClient, channelId)
  clearWorkLiveTurn(channelId)
  getCommunityDbRegistry(queryClient)?.runtime?.ws?.actions.removeActiveWorkThread(channelId, { deleted: true })
  queryClient.setQueryData<WorkThreadsListData>(communityKeys.workThreads(), (prev) =>
    prev ? { ...prev, threads: prev.threads.filter((t) => t.channelId !== channelId) } : prev,
  )
}

export function markWorkThreadTurnPersisted(
  queryClient: QueryClient,
  channelId: string,
  turnId: string,
  createdAt?: string,
): void {
  recordPersistedTurn(queryClient, channelId, turnId)
  clearWorkLiveTurn(channelId, turnId)
  let hasDifferentActiveTurn = false
  queryClient.setQueryData<WorkThreadsListData>(communityKeys.workThreads(), (prev) => {
    if (!prev) return prev
    let changed = false
    let sortKeyChanged = false
    const nextThreads = prev.threads.map((thread) => {
      if (thread.channelId !== channelId) return thread
      if (thread.activeTurnId !== turnId && !(isWorkThreadActiveStatus(thread.status) && thread.activeTurnId === null)) {
        if (isWorkThreadActiveStatus(thread.status) && thread.activeTurnId) hasDifferentActiveTurn = true
        return thread
      }
      changed = true
      const nextLastMessageAt = createdAt && (!thread.lastMessageAt || createdAt > thread.lastMessageAt)
        ? createdAt
        : thread.lastMessageAt
      if (nextLastMessageAt !== thread.lastMessageAt) {
        sortKeyChanged = true
      }
      return {
        ...thread,
        status: "idle" as const,
        activeTurnId: null,
        pendingInput: null,
        sessionPhase: undefined,
        subagents: undefined,
        ...(nextLastMessageAt !== thread.lastMessageAt ? { lastMessageAt: nextLastMessageAt } : {}),
      }
    })
    return changed ? { ...prev, threads: sortKeyChanged ? sortThreads(nextThreads) : nextThreads } : prev
  })
  const liveTurn = getWorkLiveTurn(channelId)
  const otherLiveTurn = Boolean(liveTurn && !liveTurn.terminal && liveTurn.turnId !== turnId)
  if (!hasDifferentActiveTurn && !otherLiveTurn) {
    getCommunityDbRegistry(queryClient)?.runtime?.ws?.actions.removeActiveWorkThread(
      channelId,
      createdAt ? { serverUpdatedAt: createdAt } : undefined,
    )
  }
}

function matchesPersistedWorkTurnRow(
  row: { channelId?: unknown; clientNonce?: unknown; embeds?: unknown } | undefined,
  channelId: string,
  expectedNonce: string,
  turnId: string,
): boolean {
  if (!row || row.channelId !== channelId) return false
  if (row.clientNonce === expectedNonce) return true
  return Array.isArray(row.embeds) && row.embeds.some(
    (entry: unknown) =>
      entry
      && typeof entry === "object"
      && (entry as { kind?: unknown; turnId?: unknown }).kind === "work_turn"
      && (entry as { turnId?: unknown }).turnId === turnId,
  )
}

export function hasPersistedWorkTurnMessage(
  queryClient: QueryClient,
  channelId: string,
  turnId: string,
): boolean {
  if (hasRecordedPersistedTurn(queryClient, channelId, turnId)) {
    return true
  }
  const registry = getCommunityDbRegistry(queryClient)
  if (!registry) return false
  const expectedNonce = `${WORK_TURN_NONCE_PREFIX}${turnId}`

  const latestMessageId = queryClient.getQueryData<string | null>(communityKeys.channelLatestMessage(channelId))
  if (
    typeof latestMessageId === "string"
    && matchesPersistedWorkTurnRow(registry.collections.messages.get(latestMessageId), channelId, expectedNonce, turnId)
  ) {
    recordPersistedTurn(queryClient, channelId, turnId)
    return true
  }

  const windows = queryClient.getQueriesData<MessageWindowData>({
    queryKey: communityKeys.channelMessages(channelId),
  })
  for (const [, data] of windows) {
    if (!data?.pages) continue
    for (const page of data.pages) {
      for (let i = page.messages.length - 1; i >= 0; i -= 1) {
        const ref = page.messages[i]
        if (!ref?.id) continue
        if (matchesPersistedWorkTurnRow(registry.collections.messages.get(ref.id), channelId, expectedNonce, turnId)) {
          recordPersistedTurn(queryClient, channelId, turnId)
          return true
        }
      }
    }
  }
  return false
}

function mergeSafeNonStatusMetadata(
  prev: WorkThreadSummary,
  incoming: WorkThreadSummary,
): WorkThreadSummary {
  const sameRuntime = prev.runtime === incoming.runtime
  const externalSessionPatch = sameRuntime && incoming.externalSessionId
    ? { externalSessionId: incoming.externalSessionId }
    : {}
  return {
    ...prev,
    title: incoming.title || prev.title,
    pinnedAt: incoming.pinnedAt !== undefined ? incoming.pinnedAt : prev.pinnedAt,
    archivedAt: incoming.archivedAt !== undefined ? incoming.archivedAt : prev.archivedAt,
    queuedPrompts: incoming.queuedPrompts ?? prev.queuedPrompts,
    ...externalSessionPatch,
    lastUsage: prev.lastUsage ?? incoming.lastUsage ?? null,
    lastMessageAt:
      incoming.lastMessageAt && (!prev.lastMessageAt || incoming.lastMessageAt > prev.lastMessageAt)
        ? incoming.lastMessageAt
        : prev.lastMessageAt,
  }
}

export function guardIncomingCloudWorkThreadSummary(
  prev: WorkThreadSummary | undefined,
  incoming: WorkThreadSummary,
  options?: { allowNullWhenUnresolvable?: boolean; queryClient?: QueryClient },
): WorkThreadSummary | null {
  const liveTurn = getWorkLiveTurn(incoming.channelId)
  const hasActiveLocalPendingSync = Boolean(liveTurn && !liveTurn.terminal && liveTurn.localPendingSync)
  const lastServerUpdatedAt = getLastServerUpdatedAt(options?.queryClient, incoming.channelId)

  if (isWorkThreadActiveStatus(incoming.status) && incoming.activeTurnId && isWorkTurnEnded(incoming.activeTurnId)) {
    if (prev && !isWorkThreadActiveStatus(prev.status)) {
      return mergeSafeNonStatusMetadata(prev, incoming)
    }
    if (prev && isWorkThreadActiveStatus(prev.status) && prev.activeTurnId !== incoming.activeTurnId) {
      return mergeSafeNonStatusMetadata(prev, incoming)
    }
    if (options?.allowNullWhenUnresolvable) return null
    const terminalMatch = liveTurn?.terminal && liveTurn.turnId === incoming.activeTurnId ? liveTurn.terminal : null
    return {
      ...incoming,
      status: terminalMatch?.status === "failed" ? "failed" : "idle",
      activeTurnId: null,
      pendingInput: null,
      sessionPhase: undefined,
      subagents: undefined,
      ...(terminalMatch?.status === "failed" ? { lastError: terminalMatch.error ?? "Reply failed" } : {}),
    }
  }

  if (
    !isWorkThreadActiveStatus(incoming.status)
    && prev
    && isWorkThreadActiveStatus(prev.status)
    && lastServerUpdatedAt
    && incoming.updatedAt < lastServerUpdatedAt
  ) {
    return options?.allowNullWhenUnresolvable ? null : prev
  }

  if (!isWorkThreadActiveStatus(incoming.status) && hasActiveLocalPendingSync && liveTurn) {
    if (prev && isWorkThreadActiveStatus(prev.status) && prev.activeTurnId === liveTurn.turnId) {
      return mergeSafeNonStatusMetadata(prev, incoming)
    }
    return {
      ...incoming,
      status: liveTurn.pendingInput ? "waiting_input" : "running",
      activeTurnId: liveTurn.turnId,
      pendingInput: liveTurn.pendingInput ?? null,
      ...(liveTurn.sessionPhase !== undefined && liveTurn.sessionPhase !== "reading" ? { sessionPhase: liveTurn.sessionPhase } : {}),
      ...(liveTurn.subagents !== undefined ? { subagents: liveTurn.subagents } : {}),
      ...(liveTurn.usage !== undefined ? { lastUsage: liveTurn.usage } : {}),
    }
  }

  return incoming
}

export function reconcileCloudWorkThreadSummary(
  prev: WorkThreadSummary | undefined,
  incoming: WorkThreadSummary,
  queryClient?: QueryClient,
): WorkThreadSummary {
  const guarded = guardIncomingCloudWorkThreadSummary(prev, incoming, { queryClient })
  if (queryClient) {
    recordServerUpdatedAt(queryClient, incoming.channelId, incoming.updatedAt)
  }
  return mergeWorkThreadSummary(prev, guarded ?? incoming)
}

export function patchWorkThreadCacheSafe(
  queryClient: QueryClient,
  incoming: WorkThreadSummary,
  options?: { source?: "server" | "local" },
): void {
  const source = options?.source ?? "local"
  let applied: WorkThreadSummary | null = null
  let serverUpdatedAt: string | undefined
  queryClient.setQueryData<WorkThreadsListData>(communityKeys.workThreads(), (prev) => {
    const prevThread = prev?.threads.find((t) => t.channelId === incoming.channelId)
    const safe = guardIncomingCloudWorkThreadSummary(prevThread, incoming, {
      allowNullWhenUnresolvable: true,
      queryClient,
    })
    if (!safe) return prev
    if (source === "server") {
      recordServerUpdatedAt(queryClient, incoming.channelId, incoming.updatedAt)
      if (safe === incoming) serverUpdatedAt = incoming.updatedAt
    }
    applied = mergeWorkThreadSummary(prevThread, safe)
    return prev
      ? { ...prev, threads: upsertWorkThreadSummary(prev.threads, safe) }
      : { projects: [], threads: [safe] }
  })
  if (applied) syncActiveWorkThreadOverlay(queryClient, applied, serverUpdatedAt)
}

function syncActiveWorkThreadOverlay(
  queryClient: QueryClient,
  thread: WorkThreadSummary,
  serverUpdatedAt?: string,
): void {
  const wsActions = getCommunityDbRegistry(queryClient)?.runtime?.ws?.actions
  if (!wsActions) return
  const serverOpts = serverUpdatedAt ? { serverUpdatedAt } : undefined
  if (!thread.archivedAt && thread.status === "running") {
    const cachedProjects = queryClient.getQueryData<WorkThreadsListData>(communityKeys.workThreads())?.projects
    const projectName = thread.projectId
      ? (cachedProjects?.find((p) => p.id === thread.projectId)?.name ?? null)
      : null
    wsActions.upsertActiveWorkThread({
      channelId: thread.channelId,
      title: thread.title,
      projectId: thread.projectId,
      projectName,
      updatedAt: thread.updatedAt,
      lastMessageAt: thread.lastMessageAt ?? null,
    }, serverOpts)
  } else {
    wsActions.removeActiveWorkThread(thread.channelId, serverOpts)
  }
}

export function handleWorkThreadUpdated(
  event: CommunityWorkThreadUpdated,
  { queryClient }: { queryClient: QueryClient },
): void {
  if (event.deleted || !event.thread) {
    pruneWorkThreadFromCache(queryClient, event.channelId)
    const registry = getCommunityDbRegistry(queryClient)
    if (registry) {
      retireCommunityChannelReading(registry, event.channelId, {
        reason: "resource-deleted",
        serverId: null,
      })
    }
    return
  }

  const thread = event.thread
  const prevThread = queryClient
    .getQueryData<WorkThreadsListData>(communityKeys.workThreads())
    ?.threads.find((t) => t.channelId === thread.channelId)
  const guarded = guardIncomingCloudWorkThreadSummary(prevThread, thread, {
    allowNullWhenUnresolvable: true,
    queryClient,
  })
  if (!guarded) return
  recordServerUpdatedAt(queryClient, thread.channelId, thread.updatedAt)
  const merged = mergeWorkThreadSummary(prevThread, guarded)
  syncActiveWorkThreadOverlay(queryClient, merged, guarded === thread ? thread.updatedAt : undefined)
  const liveTurn = getWorkLiveTurn(thread.channelId)

  if (
    isWorkThreadActiveStatus(thread.status)
    && thread.activeTurnId
    && liveTurn
    && !liveTurn.terminal
    && liveTurn.localPendingSync
    && thread.activeTurnId === liveTurn.turnId
  ) {
    markWorkLiveTurnCloudSynced(thread.channelId, liveTurn.turnId)
  }

  if (isWorkThreadActiveStatus(merged.status)) {
    if (merged.activeTurnId) {
      patchWorkLiveTurnMeta(merged.channelId, merged.activeTurnId, {
        pendingInput: merged.pendingInput ?? null,
        ...(merged.sessionPhase !== undefined ? { sessionPhase: merged.sessionPhase } : {}),
        ...(merged.lastUsage ? { usage: merged.lastUsage } : {}),
        ...(merged.subagents !== undefined ? { subagents: merged.subagents } : {}),
      })
    }
    const isTransientSessionTick = Boolean(
      prevThread
      && isWorkThreadActiveStatus(prevThread.status)
      && prevThread.activeTurnId
      && prevThread.activeTurnId === merged.activeTurnId
      && (
        thread.sessionPhase !== undefined
        || thread.lastUsage !== undefined
        || thread.subagents !== undefined
      ),
    )
    const shouldPatchCache = !prevThread
      || hasSidebarVisibleThreadChanges(prevThread, merged)
      || (!isTransientSessionTick && prevThread.updatedAt !== merged.updatedAt)
    if (shouldPatchCache) {
      queryClient.setQueryData<WorkThreadsListData>(communityKeys.workThreads(), (prev) =>
        prev ? { ...prev, threads: upsertWorkThreadSummary(prev.threads, merged) } : prev,
      )
    }
    return
  }

  queryClient.setQueryData<WorkThreadsListData>(communityKeys.workThreads(), (prev) =>
    prev ? { ...prev, threads: upsertWorkThreadSummary(prev.threads, merged) } : prev,
  )

  if (liveTurn && !liveTurn.terminal && (liveTurn.localPendingSync || liveTurn.optimisticPending)) {
    return
  }

  const clearEmptyPendingTerminals = () => {
    for (const pending of getWorkPendingTerminalTurns(thread.channelId)) {
      if (isEmptyLocalTerminalTurn(pending)) {
        clearWorkLiveTurn(thread.channelId, pending.turnId)
      }
    }
  }

  const completedTurnId = prevThread?.activeTurnId ?? liveTurn?.turnId
  if (merged.status === "failed" && merged.lastError?.trim() && (prevThread?.status !== "failed" || prevThread?.lastError !== merged.lastError)) {
    reportWorkAgentRuntimeError({
      runtime: merged.runtime,
      error: merged.lastError,
      channelId: merged.channelId,
      turnId: completedTurnId,
    })
  }
  if (merged.status === "failed" && completedTurnId) {
    finishWorkTurnTelemetry(completedTurnId, "failed", "cloud_ws")
    completeDesktopOnboardingSetupReply({
      channelId: thread.channelId,
      turnId: completedTurnId,
      status: "failed",
    })
  }
  if (liveTurn?.terminal && (!completedTurnId || liveTurn.turnId === completedTurnId)) {
    if (isEmptyLocalTerminalTurn(liveTurn) || hasPersistedWorkTurnMessage(queryClient, thread.channelId, liveTurn.turnId)) {
      clearWorkLiveTurn(thread.channelId, liveTurn.turnId)
      clearEmptyPendingTerminals()
    } else {
      const terminalTurnId = liveTurn.turnId
      void reconcileFocusedMessageQueries(queryClient, "dm", thread.channelId)
        .catch(() => {})
        .finally(() => {
          if (hasPersistedWorkTurnMessage(queryClient, thread.channelId, terminalTurnId)) {
            clearWorkLiveTurn(thread.channelId, terminalTurnId)
          }
          clearEmptyPendingTerminals()
        })
    }
    return
  }

  const wasActive = isWorkThreadActiveStatus(prevThread?.status) || Boolean(liveTurn)
  if (wasActive && (!completedTurnId || !hasPersistedWorkTurnMessage(queryClient, thread.channelId, completedTurnId))) {
    void reconcileFocusedMessageQueries(queryClient, "dm", thread.channelId)
      .catch(() => {})
      .finally(() => {
        if (completedTurnId) {
          clearWorkLiveTurn(thread.channelId, completedTurnId)
        }
        clearEmptyPendingTerminals()
      })
  } else {
    if (completedTurnId) {
      clearWorkLiveTurn(thread.channelId, completedTurnId)
    }
    clearEmptyPendingTerminals()
  }
}

export function handleWorkStream(
  event: CommunityWorkStream,
  { queryClient }: { queryClient: QueryClient },
): void {
  if (isWorkTurnEnded(event.turnId)) return
  const isAdmitted = getWorkLiveTurn(event.channelId)?.turnId === event.turnId
  if (!isAdmitted && hasPersistedWorkTurnMessage(queryClient, event.channelId, event.turnId)) {
    clearWorkLiveTurn(event.channelId, event.turnId)
    return
  }
  const cached = queryClient.getQueryData<WorkThreadsListData>(communityKeys.workThreads())
  const thread = cached?.threads.find((t) => t.channelId === event.channelId)
  if (thread) {
    const staleIdle = !isWorkThreadActiveStatus(thread.status)
    const mismatchedTurn = Boolean(thread.activeTurnId && thread.activeTurnId !== event.turnId)
    if (staleIdle || mismatchedTurn) {
      // Cross-client race or missed WORK_THREAD_UPDATED: avoid resurrecting an unverified
      // ghost turn, while immediately reconciling active workThreads so a live turn from
      // another client flips active and hydrates from /live.
      if (markStreamMismatchReconcileOnce(queryClient, event.channelId, event.turnId)) {
        void queryClient.invalidateQueries({
          queryKey: communityKeys.workThreads(),
          exact: true,
          refetchType: "active",
        })
      }
      return
    }
  }
  recordWorkTurnTtft(event.turnId, "cloud_ws")
  applyWorkStreamEvent(event)
}

function extractPersistedWorkTurn(
  clientNonce: string | null | undefined,
  embeds: readonly unknown[] | null | undefined,
): { turnId: string; status: WorkTurnTerminalStatus; runtime?: string; error?: string | null } | undefined {
  const embed = embeds?.find(
    (entry): entry is { kind: "work_turn"; turnId: string; status?: unknown; runtime?: unknown; error?: unknown } =>
      Boolean(
        entry
        && typeof entry === "object"
        && (entry as { kind?: unknown }).kind === "work_turn"
        && typeof (entry as { turnId?: unknown }).turnId === "string",
      ),
  )
  const rawStatus = embed?.status
  const status: WorkTurnTerminalStatus =
    rawStatus === "failed" || rawStatus === "interrupted" ? rawStatus : "completed"
  const runtime = typeof embed?.runtime === "string" ? embed.runtime : undefined
  const error = typeof embed?.error === "string" ? embed.error : null
  if (clientNonce?.startsWith(WORK_TURN_NONCE_PREFIX)) {
    return { turnId: clientNonce.slice(WORK_TURN_NONCE_PREFIX.length), status, runtime, error }
  }
  return embed ? { turnId: embed.turnId, status, runtime, error } : undefined
}

export function ensureWorkLifecycleHooksRegistered(): void {
  registerWorkLifecycleHooks("work-events", {
    onResetAccount: (queryClient) => {
      clearWorkUndoAction()
      clearDesktopOnboardingSetupTurns()
      clearReportedWorkRuntimeErrors()
      if (queryClient) clearWorkEventClientState(queryClient)
      resetWorkStreamStore()
    },
    onPruneChannel: pruneWorkThreadFromCache,
    onMessagePersisted: (queryClient, payload) => {
      const workTurn = extractPersistedWorkTurn(payload.clientNonce, payload.embeds)
      if (workTurn) {
        if (workTurn.status === "failed" && workTurn.error?.trim()) {
          reportWorkAgentRuntimeError({
            runtime: workTurn.runtime,
            error: workTurn.error,
            channelId: payload.channelId,
            turnId: workTurn.turnId,
          })
        }
        finishWorkTurnTelemetry(workTurn.turnId, workTurn.status, "cloud_ws")
        completeDesktopOnboardingSetupReply({
          channelId: payload.channelId,
          turnId: workTurn.turnId,
          status: workTurn.status,
        })
        markWorkThreadTurnPersisted(queryClient, payload.channelId, workTurn.turnId, payload.createdAt)
      }
    },
  })
}

ensureWorkLifecycleHooksRegistered()
