import type { QueryClient } from "@tanstack/react-query"
import type { LocalBridgeWorkFrame } from "@alook/shared"
import {
  hasPersistedWorkTurnMessage,
  isWorkThreadActiveStatus,
  markWorkThreadTurnPersisted,
  patchCachedWorkThread,
  type WorkThreadsListData,
} from "@/lib/community/ws/work-events"
import { communityKeys } from "@/lib/query-keys"
import {
  applyLocalWorkTurnDone,
  applyWorkStreamEvent,
  clearWorkLiveTurn,
  getWorkLiveTurn,
  isWorkTurnEnded,
  patchWorkLiveTurnMeta,
} from "@/stores/community/work-stream"

export function handleLocalWorkFrame(
  frame: LocalBridgeWorkFrame,
  { queryClient, fromSnapshot = false }: { queryClient: QueryClient; fromSnapshot?: boolean },
): void {
  const cached = queryClient.getQueryData<WorkThreadsListData>(communityKeys.workThreads())
  const thread = cached?.threads.find((t) => t.channelId === frame.channelId)
  const hasConflictingActiveTurn = Boolean(
    thread
    && isWorkThreadActiveStatus(thread.status)
    && thread.activeTurnId
    && thread.activeTurnId !== frame.turnId,
  )
  if (hasConflictingActiveTurn) return

  if (frame.type === "work:stream") {
    if (isWorkTurnEnded(frame.turnId)) return
    const isAdmitted = getWorkLiveTurn(frame.channelId)?.turnId === frame.turnId
    if (!isAdmitted && hasPersistedWorkTurnMessage(queryClient, frame.channelId, frame.turnId)) {
      clearWorkLiveTurn(frame.channelId, frame.turnId)
      return
    }
    applyWorkStreamEvent({
      type: "community:work.stream",
      channelId: frame.channelId,
      turnId: frame.turnId,
      streamSeq: frame.streamSeq,
      patch: frame.patch,
    })
    return
  }

  if (frame.type === "work:session") {
    if (isWorkTurnEnded(frame.turnId)) return
    const isAdmitted = getWorkLiveTurn(frame.channelId)?.turnId === frame.turnId
    if (!isAdmitted && hasPersistedWorkTurnMessage(queryClient, frame.channelId, frame.turnId)) return
    patchWorkLiveTurnMeta(frame.channelId, frame.turnId, {
      ...(frame.sessionPhase !== undefined ? { sessionPhase: frame.sessionPhase } : {}),
      ...(frame.usage !== undefined ? { usage: frame.usage } : {}),
      ...(frame.subagents !== undefined ? { subagents: frame.subagents } : {}),
    })
    const hasPersistentSessionField = Boolean(
      frame.externalSessionId
      || frame.resolvedModel
      || frame.resolvedEffort
      || frame.gitBranch !== undefined,
    )
    if (!hasPersistentSessionField) return
    patchCachedWorkThread(queryClient, frame.channelId, (existing) => {
      const nextExternalSessionId = frame.externalSessionId && frame.externalSessionId !== existing.externalSessionId
        ? frame.externalSessionId
        : undefined
      const nextModel = frame.resolvedModel && frame.resolvedModel !== existing.model
        ? frame.resolvedModel
        : undefined
      const nextEffort = frame.resolvedEffort && frame.resolvedEffort !== existing.effort
        ? frame.resolvedEffort
        : undefined
      const nextGitBranch = frame.gitBranch !== undefined && frame.gitBranch !== existing.gitBranch
        ? frame.gitBranch
        : undefined
      if (
        nextExternalSessionId === undefined
        && nextModel === undefined
        && nextEffort === undefined
        && nextGitBranch === undefined
      ) {
        return existing
      }
      return {
        ...existing,
        ...(nextExternalSessionId !== undefined ? { externalSessionId: nextExternalSessionId } : {}),
        ...(nextModel !== undefined ? { model: nextModel } : {}),
        ...(nextEffort !== undefined ? { effort: nextEffort } : {}),
        ...(nextGitBranch !== undefined ? { gitBranch: nextGitBranch } : {}),
      }
    })
    return
  }

  if (frame.type === "work:waiting_input") {
    if (isWorkTurnEnded(frame.turnId)) return
    const isAdmitted = getWorkLiveTurn(frame.channelId)?.turnId === frame.turnId
    if (!isAdmitted && hasPersistedWorkTurnMessage(queryClient, frame.channelId, frame.turnId)) return
    const nextPhase = frame.pendingInput ? "waiting_input" : "running"
    patchWorkLiveTurnMeta(frame.channelId, frame.turnId, {
      pendingInput: frame.pendingInput,
      sessionPhase: nextPhase,
    })
    patchCachedWorkThread(queryClient, frame.channelId, (existing) => ({
      ...existing,
      status: frame.pendingInput ? "waiting_input" : "running",
      activeTurnId: frame.turnId,
      pendingInput: frame.pendingInput,
      sessionPhase: nextPhase,
      updatedAt: new Date().toISOString(),
    }))
    return
  }

  if (isWorkTurnEnded(frame.turnId)) return
  if (hasPersistedWorkTurnMessage(queryClient, frame.channelId, frame.turnId)) {
    markWorkThreadTurnPersisted(queryClient, frame.channelId, frame.turnId)
    return
  }
  const existingLive = getWorkLiveTurn(frame.channelId)
  if (existingLive && !existingLive.terminal && existingLive.turnId !== frame.turnId) {
    return
  }
  applyLocalWorkTurnDone(frame.channelId, frame)
  if (fromSnapshot) {
    patchCachedWorkThread(queryClient, frame.channelId, (existing) => {
      if (existing.activeTurnId !== frame.turnId) return existing
      return {
        ...existing,
        status: frame.status === "failed" ? "failed" : "idle",
        activeTurnId: null,
        pendingInput: null,
        sessionPhase: undefined,
        subagents: undefined,
        lastError: frame.status === "failed" ? (frame.error ?? "Turn failed") : null,
        ...(frame.externalSessionId ? { externalSessionId: frame.externalSessionId } : {}),
        ...(frame.resolvedModel ? { model: frame.resolvedModel } : {}),
        ...(frame.resolvedEffort ? { effort: frame.resolvedEffort } : {}),
        ...(frame.gitBranch !== undefined ? { gitBranch: frame.gitBranch } : {}),
        ...(frame.usage ? { lastUsage: frame.usage } : {}),
      }
    })
    return
  }
  const nowIso = new Date().toISOString()
  patchCachedWorkThread(queryClient, frame.channelId, (existing) => ({
    ...existing,
    status: frame.status === "failed" ? "failed" : "idle",
    activeTurnId: null,
    pendingInput: null,
    sessionPhase: undefined,
    subagents: undefined,
    lastError: frame.status === "failed" ? (frame.error ?? "Turn failed") : null,
    ...(frame.externalSessionId ? { externalSessionId: frame.externalSessionId } : {}),
    ...(frame.resolvedModel ? { model: frame.resolvedModel } : {}),
    ...(frame.resolvedEffort ? { effort: frame.resolvedEffort } : {}),
    ...(frame.gitBranch !== undefined ? { gitBranch: frame.gitBranch } : {}),
    ...(frame.usage ? { lastUsage: frame.usage } : {}),
    updatedAt: nowIso,
    lastMessageAt: existing.lastMessageAt && existing.lastMessageAt > nowIso ? existing.lastMessageAt : nowIso,
  }))
}
