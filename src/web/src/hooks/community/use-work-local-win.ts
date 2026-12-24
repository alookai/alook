"use client"

import { useCallback, useContext, useEffect, useRef, useState, useSyncExternalStore } from "react"
import { QueryClientContext, type QueryClient } from "@tanstack/react-query"
import {
  formatHandle,
  WORK_LOCAL_MACHINE_HEADER,
  WORK_TURN_ID_REGEX,
  type WorkAttachmentRef,
  type WorkQueuedPrompt,
  type WorkThreadSummary,
} from "@alook/shared"
import { isDesktop, isTauri } from "@alook/shared/mode"
import { apiFetch, toastApiError } from "@/lib/api/client"
import { ApiError } from "@/lib/errors"
import { communityKeys } from "@/lib/query-keys"
import { getCommunityDbRegistry } from "@/lib/community-db/collections"
import {
  ensureLocalBridgeStatus,
  getCachedLocalBridgeStatus,
  subscribeLocalBridgeStatus,
  type LocalBridgeStatus,
} from "@/lib/community/notifications/desktop-local-bridge"
import {
  generateLocalWorkId,
  isLocalWorkThread,
  isPickWorkDirectorySupported,
  localWorkAckSync,
  localWorkCancelUnsynced,
  localWorkCheckCwd,
  localWorkRespond,
  localWorkSend,
  localWorkSnapshot,
  localWorkSteer,
  localWorkStop,
  pickWorkDirectory,
  subscribeLocalWorkEvents,
  subscribePickWorkDirectorySupport,
} from "@/lib/community/notifications/desktop-local-work-bridge"
import { handleLocalWorkFrame } from "@/lib/community/work/local-work-events"
import {
  hasPersistedWorkTurnMessage,
  isWorkThreadActiveStatus,
  patchWorkThreadCacheSafe,
  pruneWorkThreadFromCache,
  upsertWorkThreadSummary,
  type WorkThreadsListData,
} from "@/lib/community/ws/work-events"
import {
  beginWorkTurnTelemetry,
  clearWorkLiveTurn,
  getWorkLiveTurn,
  getWorkPendingTerminalTurns,
  hydrateWorkLiveTurn,
  isWorkTurnEnded,
  isWorkTurnFinalized,
  isWorkTurnLocallyTerminal,
  markWorkLiveTurnCloudSynced,
  patchWorkLiveTurnMeta,
  startOptimisticWorkLiveTurn,
  waitForWorkTurnFinalized,
} from "@/stores/community/work-stream"

export type SendWorkTurnInput = {
  channelId: string
  content: string
  attachments?: string[]
  attachmentRefs?: WorkAttachmentRef[]
  replyToId?: string
  clientNonce?: string
  retryMessageId?: string
  retryClientNonce?: string
  priorTurnIds?: readonly string[]
  onLocalHardReject?: () => void
  runtime?: string
  model?: string | null
  effort?: string | null
  mode?: "send" | "steer" | "queue"
  ownerHandle?: string
}

export type SendWorkTurnResult = {
  mode?: "send" | "steer" | "queue"
  thread?: WorkThreadSummary
  turnId?: string | null
  deduped?: boolean
  steerId?: string
  queuedPrompt?: WorkQueuedPrompt
  localDispatched?: boolean
  clearedMessageIds?: string[]
}

export type RespondWorkInputPayload = {
  channelId: string
  requestId: string
  turnId: string
  optionId?: string
  text?: string
  approved?: boolean
}

export type CheckWorkCwdResult = {
  ok: boolean
  exists: boolean
  isGitRepo: boolean
  gitBranch?: string | null
  error?: string
}

const PRIOR_TURN_FINALIZE_WAIT_MS = 5_000
const queryClientBridgeSubscriptions = new WeakMap<QueryClient, { count: number; unsubscribe: () => void }>()

function extractLocalErrorMessage(body: unknown, fallback: string): string {
  if (
    typeof body === "object"
    && body !== null
    && "error" in body
    && typeof (body as { error?: unknown }).error === "string"
  ) {
    const trimmed = (body as { error: string }).error.trim()
    if (trimmed.length > 0) return trimmed
  }
  return fallback
}

function shouldFallbackLocalCommandToCloud(status: number): boolean {
  return status === 0 || status === 401 || status === 404 || status >= 500
}

function acquireQueryClientLocalWorkSubscription(queryClient: QueryClient): () => void {
  const existing = queryClientBridgeSubscriptions.get(queryClient)
  if (existing) {
    existing.count += 1
  } else {
    const unsubscribe = subscribeLocalWorkEvents({
      onFrame: (frame) => {
        handleLocalWorkFrame(frame, { queryClient })
      },
    })
    queryClientBridgeSubscriptions.set(queryClient, { count: 1, unsubscribe })
  }
  let released = false
  return () => {
    if (released) return
    released = true
    const entry = queryClientBridgeSubscriptions.get(queryClient)
    if (!entry) return
    entry.count -= 1
    if (entry.count <= 0) {
      queryClientBridgeSubscriptions.delete(queryClient)
      entry.unsubscribe()
    }
  }
}

function getHttpStatus(error: unknown): number | null {
  if (error instanceof ApiError) return error.status
  if (
    typeof error === "object"
    && error !== null
    && "status" in error
    && typeof (error as { status?: unknown }).status === "number"
  ) {
    return (error as { status: number }).status
  }
  return null
}

function isHardCloudRejection(error: unknown): boolean {
  const status = getHttpStatus(error)
  return status === 401 || status === 403 || status === 404 || status === 409
}

function resolveViewerUserId(queryClient: QueryClient, explicitUserId?: string | null): string | null {
  return explicitUserId ?? getCommunityDbRegistry(queryClient)?.accountId ?? null
}

function findCachedThread(queryClient: QueryClient, channelId: string): WorkThreadSummary | undefined {
  return queryClient
    .getQueryData<WorkThreadsListData>(communityKeys.workThreads())
    ?.threads.find((t) => t.channelId === channelId)
}

export function useLocalBridgeStatus(): LocalBridgeStatus {
  const status = useSyncExternalStore(
    subscribeLocalBridgeStatus,
    getCachedLocalBridgeStatus,
    getCachedLocalBridgeStatus,
  )
  useEffect(() => {
    if (!isTauri() || !isDesktop()) return
    void ensureLocalBridgeStatus()
  }, [])
  return status
}

export function usePickWorkDirectorySupported(): boolean {
  return useSyncExternalStore(
    subscribePickWorkDirectorySupport,
    isPickWorkDirectorySupported,
    () => false,
  )
}

export function useWorkDirectoryPicker(open: boolean, machineId: string) {
  const [pickingDirectory, setPickingDirectory] = useState(false)
  const [prevScope, setPrevScope] = useState({ open, machineId })
  const pickingRef = useRef(false)
  const pickRequestIdRef = useRef(0)

  if (prevScope.open !== open || prevScope.machineId !== machineId) {
    setPrevScope({ open, machineId })
    if (pickingDirectory) {
      setPickingDirectory(false)
    }
  }

  const invalidatePick = useCallback(() => {
    pickRequestIdRef.current += 1
    pickingRef.current = false
    setPickingDirectory(false)
  }, [])

  useEffect(() => {
    if (!open) {
      pickRequestIdRef.current += 1
      pickingRef.current = false
    }
  }, [open])

  useEffect(() => {
    pickRequestIdRef.current += 1
    pickingRef.current = false
  }, [machineId])

  useEffect(() => () => {
    pickRequestIdRef.current += 1
    pickingRef.current = false
  }, [])

  const pickDirectory = useCallback(
    async (options: { defaultPath?: string; title?: string }): Promise<string | null> => {
      if (pickingRef.current) return null
      const requestId = pickRequestIdRef.current + 1
      pickRequestIdRef.current = requestId
      pickingRef.current = true
      setPickingDirectory(true)
      try {
        const selected = await pickWorkDirectory(options)
        if (pickRequestIdRef.current !== requestId) return null
        return selected
      } finally {
        if (pickRequestIdRef.current === requestId) {
          pickingRef.current = false
          setPickingDirectory(false)
        }
      }
    },
    [],
  )

  return {
    pickingDirectory,
    pickDirectory,
    invalidatePick,
  }
}

export function useLocalWorkBridgeSubscription(
  enabled: boolean,
  currentUserId?: string | null,
): void {
  const queryClient = useContext(QueryClientContext)
  const bridge = useLocalBridgeStatus()
  const userId = queryClient ? resolveViewerUserId(queryClient, currentUserId) : (currentUserId ?? null)
  const ownerAllowed = !bridge.ownerUserId || bridge.ownerUserId === userId
  const runtimeEligible = Boolean(enabled && queryClient && isTauri() && isDesktop() && ownerAllowed)
  const activeSubRef = useRef<{ queryClient: QueryClient; release: () => void } | null>(null)

  useEffect(() => {
    if (!runtimeEligible || !queryClient) {
      activeSubRef.current?.release()
      activeSubRef.current = null
      return
    }
    if (activeSubRef.current && activeSubRef.current.queryClient !== queryClient) {
      activeSubRef.current.release()
      activeSubRef.current = null
    }
    if (bridge.available && !activeSubRef.current) {
      activeSubRef.current = {
        queryClient,
        release: acquireQueryClientLocalWorkSubscription(queryClient),
      }
    }
  }, [bridge.available, queryClient, runtimeEligible])

  useEffect(() => () => {
    activeSubRef.current?.release()
    activeSubRef.current = null
  }, [])
}

type LocalSnapshotHydrationResult = "hydrated" | "empty" | "failed"

export type LocalWorkSnapshotHydrationState = {
  isLocal: boolean
  snapshotFailed: boolean
}

async function hydrateFromLocalWorkSnapshot(
  queryClient: QueryClient,
  channelId: string,
  machineId: string,
  isCancelled?: () => boolean,
): Promise<LocalSnapshotHydrationResult> {
  let snap: Awaited<ReturnType<typeof localWorkSnapshot>>
  try {
    snap = await localWorkSnapshot(channelId, machineId)
  } catch {
    return "failed"
  }
  if (isCancelled?.()) return "empty"
  if (!snap) return "failed"
  if (snap.live) {
    if (isWorkTurnEnded(snap.live.turnId) || hasPersistedWorkTurnMessage(queryClient, channelId, snap.live.turnId)) {
      return "empty"
    }
    const prev = findCachedThread(queryClient, channelId)
    const hasConflictingActiveTurn = Boolean(
      prev
      && isWorkThreadActiveStatus(prev.status)
      && prev.activeTurnId
      && prev.activeTurnId !== snap.live.turnId,
    )
    if (hasConflictingActiveTurn) return "empty"
    const existingLive = getWorkLiveTurn(channelId)
    if (existingLive && !existingLive.terminal && existingLive.turnId !== snap.live.turnId) {
      return "empty"
    }
    hydrateWorkLiveTurn(channelId, snap.live)
    if (prev) {
      patchWorkThreadCacheSafe(queryClient, {
        ...prev,
        status: snap.live.pendingInput ? "waiting_input" : "running",
        activeTurnId: snap.live.turnId,
        pendingInput: snap.live.pendingInput ?? null,
        ...(snap.live.sessionPhase !== undefined ? { sessionPhase: snap.live.sessionPhase } : {}),
        ...(snap.live.usage !== undefined ? { lastUsage: snap.live.usage } : {}),
        ...(snap.live.subagents !== undefined ? { subagents: snap.live.subagents } : {}),
        updatedAt: new Date().toISOString(),
      })
    }
    return "hydrated"
  }
  if (snap.terminal) {
    if (isWorkTurnEnded(snap.terminal.turnId) || hasPersistedWorkTurnMessage(queryClient, channelId, snap.terminal.turnId)) {
      return "empty"
    }
    const prev = findCachedThread(queryClient, channelId)
    const hasConflictingActiveTurn = Boolean(
      prev
      && isWorkThreadActiveStatus(prev.status)
      && prev.activeTurnId
      && prev.activeTurnId !== snap.terminal.turnId,
    )
    if (hasConflictingActiveTurn) return "empty"
    const existingLive = getWorkLiveTurn(channelId)
    if (existingLive && !existingLive.terminal && existingLive.turnId !== snap.terminal.turnId) {
      return "empty"
    }
    handleLocalWorkFrame(snap.terminal, { queryClient, fromSnapshot: true })
    return "hydrated"
  }
  return "empty"
}

export function useLocalWorkSnapshotHydration(
  channelId: string | null,
  thread: WorkThreadSummary | null,
  currentUserId?: string | null,
  needsHydration = false,
): LocalWorkSnapshotHydrationState {
  const queryClient = useContext(QueryClientContext)
  const bridge = useLocalBridgeStatus()
  const userId = queryClient ? resolveViewerUserId(queryClient, currentUserId) : (currentUserId ?? null)
  const threadMachineId = thread?.machineId ?? null
  const isLocal = isLocalWorkThread(bridge, threadMachineId, userId)
  const prevConnectedRef = useRef<boolean | null>(null)
  const scopeKey = channelId && threadMachineId ? `${channelId}\0${threadMachineId}` : null
  const [failedScopeKey, setFailedScopeKey] = useState<string | null>(null)
  const activeTurnId = isWorkThreadActiveStatus(thread?.status) ? (thread?.activeTurnId ?? null) : null
  const activeTurnRef = useRef<{ scopeKey: string | null; activeTurnId: string | null; needsHydration: boolean }>({
    scopeKey,
    activeTurnId,
    needsHydration,
  })
  const expectActiveRef = useRef(Boolean(activeTurnId || needsHydration))
  useEffect(() => {
    expectActiveRef.current = Boolean(activeTurnId || needsHydration)
  }, [activeTurnId, needsHydration])

  useEffect(() => {
    prevConnectedRef.current = null
    if (!channelId || !isLocal || !threadMachineId || !queryClient || !scopeKey) return
    let cancelled = false
    const isCancelled = () => cancelled
    const runSnapshot = async () => {
      const result = await hydrateFromLocalWorkSnapshot(queryClient, channelId, threadMachineId, isCancelled)
      if (cancelled) return
      const shouldFallback = result === "failed" || (result === "empty" && expectActiveRef.current)
      setFailedScopeKey(shouldFallback ? scopeKey : null)
    }
    void runSnapshot()
    const unsubscribe = subscribeLocalWorkEvents({
      onStateChange: ({ connected }) => {
        const wasConnected = prevConnectedRef.current
        prevConnectedRef.current = connected
        if (!cancelled && connected && wasConnected === false) {
          void runSnapshot()
        }
      },
    })
    return () => {
      cancelled = true
      unsubscribe()
    }
  }, [channelId, isLocal, queryClient, scopeKey, threadMachineId])

  useEffect(() => {
    const prev = activeTurnRef.current
    activeTurnRef.current = { scopeKey, activeTurnId, needsHydration }
    if (!channelId || !isLocal || !threadMachineId || !queryClient || !scopeKey) return
    if (prev.scopeKey !== scopeKey) return
    const turnActivated = Boolean(activeTurnId && activeTurnId !== prev.activeTurnId)
    const gapDetected = Boolean(needsHydration && !prev.needsHydration)
    if (!turnActivated && !gapDetected) return
    const currentLive = getWorkLiveTurn(channelId)
    if (
      !gapDetected
      && currentLive
      && !currentLive.terminal
      && !currentLive.needsHydration
      && currentLive.turnId === activeTurnId
    ) {
      return
    }
    let cancelled = false
    void (async () => {
      const result = await hydrateFromLocalWorkSnapshot(queryClient, channelId, threadMachineId, () => cancelled)
      if (cancelled) return
      const shouldFallback = result === "failed" || (result === "empty" && expectActiveRef.current)
      setFailedScopeKey(shouldFallback ? scopeKey : null)
    })()
    return () => {
      cancelled = true
    }
  }, [activeTurnId, channelId, isLocal, needsHydration, queryClient, scopeKey, threadMachineId])

  return {
    isLocal,
    snapshotFailed: Boolean(isLocal && scopeKey && failedScopeKey === scopeKey),
  }
}

export function useClearPersistedLocalTerminalTurn(
  channelId: string,
  persistedLocalTerminalKey: string,
): void {
  useEffect(() => {
    if (!persistedLocalTerminalKey) return
    for (const turnId of persistedLocalTerminalKey.split("\0")) {
      if (!turnId) continue
      const live = getWorkLiveTurn(channelId)
      if (live?.terminal && live.turnId === turnId) {
        clearWorkLiveTurn(channelId, turnId)
      } else if (getWorkPendingTerminalTurns(channelId).some((turn) => turn.turnId === turnId)) {
        clearWorkLiveTurn(channelId, turnId)
      }
    }
  }, [channelId, persistedLocalTerminalKey])
}

export async function sendWorkTurnLocalFirst(
  queryClient: QueryClient,
  input: SendWorkTurnInput,
  currentUserId?: string | null,
): Promise<SendWorkTurnResult> {
  const {
    channelId,
    attachmentRefs,
    retryClientNonce,
    priorTurnIds: extraPriorTurnIds,
    onLocalHardReject,
    ownerHandle: explicitOwnerHandle,
    ...cloudBase
  } = input
  const mode = input.mode ?? "send"
  if (mode === "queue") {
    return apiFetch<SendWorkTurnResult>(
      `/api/work/threads/${encodeURIComponent(channelId)}/send`,
      { method: "POST", body: JSON.stringify(cloudBase) },
    )
  }

  const prevThread = findCachedThread(queryClient, channelId)
  const bridge = await ensureLocalBridgeStatus()
  const userId = resolveViewerUserId(queryClient, currentUserId)
  const isLocal = Boolean(prevThread && isLocalWorkThread(bridge, prevThread.machineId, userId))
  const attachmentsCompatible = !input.attachments?.length || attachmentRefs?.length === input.attachments.length

  if (mode === "send" && isLocal && attachmentsCompatible && prevThread?.machineId) {
    const machineId = prevThread.machineId
    const turnId = generateLocalWorkId("wt")
    const isRetry = Boolean(input.retryMessageId)
    const clientNonce = isRetry
      ? (retryClientNonce && !retryClientNonce.toLowerCase().startsWith("srv:")
          ? retryClientNonce
          : undefined)
      : (input.clientNonce ?? generateLocalWorkId("wt"))
    const runtime = input.runtime ?? prevThread.runtime
    const runtimeChanged = runtime !== prevThread.runtime
    const externalSessionId = runtimeChanged ? null : (prevThread.externalSessionId ?? null)
    const model = input.model !== undefined ? input.model : prevThread.model
    const effort = input.effort !== undefined ? input.effort : prevThread.effort

    const collectUnpersistedPriorTerminals = () => {
      const ids = new Set<string>()
      for (const id of extraPriorTurnIds ?? []) {
        if (id && id !== turnId && isWorkTurnLocallyTerminal(id) && !isWorkTurnFinalized(id)) {
          ids.add(id)
        }
      }
      for (const turn of getWorkPendingTerminalTurns(channelId)) {
        if (turn.turnId !== turnId && isWorkTurnLocallyTerminal(turn.turnId) && !isWorkTurnFinalized(turn.turnId)) {
          ids.add(turn.turnId)
        }
      }
      const existingLive = getWorkLiveTurn(channelId)
      if (
        existingLive?.terminal
        && existingLive.turnId !== turnId
        && isWorkTurnLocallyTerminal(existingLive.turnId)
        && !isWorkTurnFinalized(existingLive.turnId)
      ) {
        ids.add(existingLive.turnId)
      }
      return ids
    }
    const priorTurnIdSet = collectUnpersistedPriorTerminals()

    const viewerProfile = userId ? getCommunityDbRegistry(queryClient)?.collections.profiles.get(userId) : undefined
    const ownerHandle = explicitOwnerHandle
      ?? (viewerProfile?.name && viewerProfile?.discriminator
        ? formatHandle(viewerProfile.name, viewerProfile.discriminator)
        : undefined)

    beginWorkTurnTelemetry(turnId, "local_bridge")
    const localRes = await localWorkSend({
      machineId,
      channelId,
      turnId,
      prompt: input.content,
      ...(clientNonce ? { clientNonce } : {}),
      ...(attachmentRefs?.length ? { attachments: attachmentRefs } : {}),
      runtime,
      cwd: prevThread.cwd,
      model,
      effort,
      externalSessionId,
      ...(ownerHandle
        ? {
            ownerHandle,
            sender: {
              role: "owner" as const,
              handle: ownerHandle,
              ...(viewerProfile?.name ? { displayName: viewerProfile.name } : {}),
            },
          }
        : {}),
    })

    if (!localRes.ok) {
      if (localRes.status === 409) {
        void queryClient.invalidateQueries({ queryKey: communityKeys.workThreads(), exact: true })
        void hydrateFromLocalWorkSnapshot(queryClient, channelId, machineId)
        throw new ApiError(
          extractLocalErrorMessage(localRes.body, "This thread is already working on a request"),
          409,
        )
      }
      if (!shouldFallbackLocalCommandToCloud(localRes.status)) {
        throw new ApiError(extractLocalErrorMessage(localRes.body, "Failed to send prompt"), localRes.status)
      }
    } else {
      for (const id of collectUnpersistedPriorTerminals()) {
        priorTurnIdSet.add(id)
      }
      const priorTurnIds = [...priorTurnIdSet]

      startOptimisticWorkLiveTurn(channelId, turnId, { sessionPhase: "starting", localPendingSync: true })
      const latestThread = findCachedThread(queryClient, channelId) ?? prevThread
      const liveAfterStart = getWorkLiveTurn(channelId)
      const sameTurnLive = liveAfterStart?.turnId === turnId ? liveAfterStart : null
      const hasSameTurnEarlyState = latestThread.activeTurnId === turnId || Boolean(sameTurnLive)
      const nextPendingInput = hasSameTurnEarlyState
        ? (sameTurnLive?.pendingInput !== undefined ? sameTurnLive.pendingInput : (latestThread.pendingInput ?? null))
        : null
      const nextStatus = hasSameTurnEarlyState && (latestThread.status === "waiting_input" || Boolean(nextPendingInput))
        ? "waiting_input"
        : "running"
      const nextSessionPhase = hasSameTurnEarlyState
        ? (sameTurnLive?.sessionPhase && sameTurnLive.sessionPhase !== "reading"
            ? sameTurnLive.sessionPhase
            : (latestThread.sessionPhase ?? "starting"))
        : "starting"
      const nextSubagents = hasSameTurnEarlyState
        ? (sameTurnLive?.subagents ?? latestThread.subagents)
        : undefined
      const nextLastUsage = hasSameTurnEarlyState
        ? (sameTurnLive?.usage ?? latestThread.lastUsage)
        : latestThread.lastUsage
      const optimisticThread: WorkThreadSummary = {
        ...latestThread,
        status: nextStatus,
        activeTurnId: turnId,
        lastError: null,
        pendingInput: nextPendingInput,
        sessionPhase: nextSessionPhase,
        subagents: nextSubagents,
        runtime,
        ...(runtimeChanged ? { externalSessionId: null } : {}),
        model: hasSameTurnEarlyState && latestThread.model !== prevThread.model ? latestThread.model : model,
        effort: hasSameTurnEarlyState && latestThread.effort !== prevThread.effort ? latestThread.effort : effort,
        ...(hasSameTurnEarlyState && latestThread.gitBranch !== undefined ? { gitBranch: latestThread.gitBranch } : {}),
        ...(nextLastUsage !== undefined ? { lastUsage: nextLastUsage } : {}),
        updatedAt: new Date().toISOString(),
      }
      if (!isWorkTurnEnded(turnId)) {
        patchWorkThreadCacheSafe(queryClient, optimisticThread)
      }

      let cancelledUnsynced = false
      const cancelUnsyncedOnce = (): Promise<void> => {
        if (cancelledUnsynced) return Promise.resolve()
        cancelledUnsynced = true
        return localWorkCancelUnsynced({ machineId, channelId, turnId }).then(() => undefined, () => undefined)
      }
      const postCloudLocalDispatched = () =>
        apiFetch<SendWorkTurnResult>(
          `/api/work/threads/${encodeURIComponent(channelId)}/send`,
          {
            method: "POST",
            headers: { [WORK_LOCAL_MACHINE_HEADER]: machineId },
            onUnauthorized: async () => {
              await cancelUnsyncedOnce()
              return true
            },
            body: JSON.stringify({
              ...cloudBase,
              ...(!isRetry && clientNonce ? { clientNonce } : {}),
              turnId,
              localDispatched: true,
            }),
          },
        )
      const handleCloudSynced = (cloudRes: SendWorkTurnResult) => {
        markWorkLiveTurnCloudSynced(channelId, turnId)
        for (const id of extraPriorTurnIds ?? []) {
          if (id && id !== turnId) clearWorkLiveTurn(channelId, id)
        }
        void localWorkAckSync({ machineId, channelId, turnId })
        if (cloudRes.thread) {
          patchWorkThreadCacheSafe(queryClient, cloudRes.thread, { source: "server" })
        }
      }
      const handleHardRejection = (err: unknown) => {
        void cancelUnsyncedOnce()
        clearWorkLiveTurn(channelId, turnId)
        if (!isRetry && clientNonce) {
          getCommunityDbRegistry(queryClient)?.runtime.messageStream.actions.dispatch(
            { kind: "dm", id: channelId },
            { type: "terminalReject", nonce: clientNonce },
          )
        }
        onLocalHardReject?.()
        const status = getHttpStatus(err)
        if (status === 404) {
          pruneWorkThreadFromCache(queryClient, channelId)
        } else {
          queryClient.setQueryData<WorkThreadsListData>(communityKeys.workThreads(), (prev) => {
            if (!prev) return prev
            const current = prev.threads.find((t) => t.channelId === channelId)
            if (!current || (current.activeTurnId !== turnId && current.activeTurnId !== null)) {
              return prev
            }
            return { ...prev, threads: upsertWorkThreadSummary(prev.threads, prevThread) }
          })
        }
        void queryClient.invalidateQueries({ queryKey: communityKeys.workThreads(), exact: true })
        toastApiError(err, "Failed to send prompt")
      }

      void (async () => {
        try {
          const cloudRes = await postCloudLocalDispatched()
          handleCloudSynced(cloudRes)
        } catch (err: unknown) {
          if (!isHardCloudRejection(err)) return
          if (getHttpStatus(err) === 409 && priorTurnIds.length > 0) {
            await Promise.all(
              priorTurnIds.map((priorId) => waitForWorkTurnFinalized(priorId, PRIOR_TURN_FINALIZE_WAIT_MS)),
            )
            if (cancelledUnsynced || isWorkTurnFinalized(turnId) || !findCachedThread(queryClient, channelId)) {
              return
            }
            try {
              const retryRes = await postCloudLocalDispatched()
              handleCloudSynced(retryRes)
              return
            } catch (retryErr: unknown) {
              if (!isHardCloudRejection(retryErr)) return
              handleHardRejection(retryErr)
              return
            }
          }
          handleHardRejection(err)
        }
      })()

      return { mode: "send", thread: optimisticThread, turnId, localDispatched: true }
    }
  }

  if (mode === "steer" && isLocal && attachmentsCompatible && prevThread?.machineId) {
    const activeTurnId = prevThread.activeTurnId ?? getWorkLiveTurn(channelId)?.turnId ?? null
    if (activeTurnId && WORK_TURN_ID_REGEX.test(activeTurnId)) {
      const machineId = prevThread.machineId
      const steerId = generateLocalWorkId("ws")
      const localRes = await localWorkSteer({
        machineId,
        channelId,
        turnId: activeTurnId,
        steerId,
        prompt: input.content,
        ...(attachmentRefs?.length ? { attachments: attachmentRefs } : {}),
      })
      if (!localRes.ok) {
        if (localRes.status === 409) {
          void queryClient.invalidateQueries({ queryKey: communityKeys.workThreads(), exact: true })
          throw new ApiError(extractLocalErrorMessage(localRes.body, "This task has already finished"), 409)
        }
        if (!shouldFallbackLocalCommandToCloud(localRes.status)) {
          throw new ApiError(extractLocalErrorMessage(localRes.body, "Couldn't send your follow-up"), localRes.status)
        }
      } else {
        void apiFetch<SendWorkTurnResult>(
          `/api/work/threads/${encodeURIComponent(channelId)}/send`,
          {
            method: "POST",
            headers: { [WORK_LOCAL_MACHINE_HEADER]: machineId },
            body: JSON.stringify({
              ...cloudBase,
              mode: "steer",
              steerId,
              localDispatched: true,
            }),
          },
        )
          .then((cloudRes) => {
            if (cloudRes.thread) patchWorkThreadCacheSafe(queryClient, cloudRes.thread, { source: "server" })
          })
          .catch((err: unknown) => {
            if (isHardCloudRejection(err)) {
              if (input.clientNonce) {
                getCommunityDbRegistry(queryClient)?.runtime.messageStream.actions.dispatch(
                  { kind: "dm", id: channelId },
                  { type: "terminalReject", nonce: input.clientNonce },
                )
              }
              void queryClient.invalidateQueries({ queryKey: communityKeys.workThreads(), exact: true })
              toastApiError(err, "Failed to send prompt")
            }
          })
        return { mode: "steer", turnId: activeTurnId, steerId, localDispatched: true }
      }
    }
  }

  return apiFetch<SendWorkTurnResult>(
    `/api/work/threads/${encodeURIComponent(channelId)}/send`,
    { method: "POST", body: JSON.stringify(cloudBase) },
  )
}

export async function respondWorkInputLocalFirst(
  queryClient: QueryClient,
  input: RespondWorkInputPayload,
  currentUserId?: string | null,
): Promise<{ ok: boolean; localDispatched?: boolean }> {
  const { channelId, ...body } = input
  const thread = findCachedThread(queryClient, channelId)
  const bridge = await ensureLocalBridgeStatus()
  const userId = resolveViewerUserId(queryClient, currentUserId)

  if (thread?.machineId && isLocalWorkThread(bridge, thread.machineId, userId) && WORK_TURN_ID_REGEX.test(body.turnId)) {
    const machineId = thread.machineId
    const localRes = await localWorkRespond({
      machineId,
      channelId,
      turnId: body.turnId,
      requestId: body.requestId,
      ...(body.optionId !== undefined ? { optionId: body.optionId } : {}),
      ...(body.text !== undefined ? { text: body.text } : {}),
      ...(body.approved !== undefined ? { approved: body.approved } : {}),
    })
    if (!localRes.ok) {
      if (localRes.status === 409) {
        void queryClient.invalidateQueries({ queryKey: communityKeys.workThreads(), exact: true })
        throw new ApiError(extractLocalErrorMessage(localRes.body, "This task has already finished"), 409)
      }
      if (!shouldFallbackLocalCommandToCloud(localRes.status)) {
        throw new ApiError(extractLocalErrorMessage(localRes.body, "Failed to send response"), localRes.status)
      }
    } else {
      patchWorkLiveTurnMeta(channelId, body.turnId, { pendingInput: null, sessionPhase: "running" })
      patchWorkThreadCacheSafe(queryClient, {
        ...thread,
        status: "running",
        pendingInput: null,
        sessionPhase: "running",
        updatedAt: new Date().toISOString(),
      })
      void apiFetch<{ ok: boolean }>(
        `/api/work/threads/${encodeURIComponent(channelId)}/respond`,
        {
          method: "POST",
          headers: { [WORK_LOCAL_MACHINE_HEADER]: machineId },
          body: JSON.stringify({ ...body, localDispatched: true }),
        },
      ).catch((err: unknown) => {
        if (isHardCloudRejection(err)) {
          void queryClient.invalidateQueries({ queryKey: communityKeys.workThreads(), exact: true })
        }
      })
      return { ok: true, localDispatched: true }
    }
  }

  return apiFetch<{ ok: boolean }>(
    `/api/work/threads/${encodeURIComponent(channelId)}/respond`,
    { method: "POST", body: JSON.stringify(body) },
  )
}

export async function stopWorkThreadLocalFirst(
  queryClient: QueryClient,
  channelId: string,
  currentUserId?: string | null,
): Promise<{ stopped?: boolean; thread?: WorkThreadSummary }> {
  const thread = findCachedThread(queryClient, channelId)
  const liveTurn = getWorkLiveTurn(channelId)
  const bridge = await ensureLocalBridgeStatus()
  const userId = resolveViewerUserId(queryClient, currentUserId)

  if (thread?.machineId && isLocalWorkThread(bridge, thread.machineId, userId)) {
    const machineId = thread.machineId
    const candidateTurnId = thread.activeTurnId ?? liveTurn?.turnId
    const turnId = candidateTurnId && WORK_TURN_ID_REGEX.test(candidateTurnId) ? candidateTurnId : undefined
    const [localSettled, cloudSettled] = await Promise.allSettled([
      localWorkStop({ machineId, channelId, ...(turnId ? { turnId } : {}) }),
      apiFetch<{ stopped?: boolean; thread?: WorkThreadSummary }>(`/api/work/threads/${encodeURIComponent(channelId)}/stop`, { method: "POST" }),
    ])
    if (cloudSettled.status === "fulfilled") {
      return cloudSettled.value
    }
    if (localSettled.status === "fulfilled" && localSettled.value.ok) {
      return {}
    }
    throw cloudSettled.reason
  }

  return apiFetch<{ stopped?: boolean; thread?: WorkThreadSummary }>(
    `/api/work/threads/${encodeURIComponent(channelId)}/stop`,
    { method: "POST" },
  )
}

export async function checkWorkProjectCwdLocalFirst(
  machineId: string,
  cwd: string,
  currentUserId?: string | null,
): Promise<CheckWorkCwdResult> {
  const bridge = await ensureLocalBridgeStatus()
  if (isLocalWorkThread(bridge, machineId, currentUserId ?? null)) {
    const localRes = await localWorkCheckCwd({ machineId, cwd })
    if (
      localRes.ok
      && localRes.body
      && typeof localRes.body.exists === "boolean"
      && typeof localRes.body.isGitRepo === "boolean"
    ) {
      return {
        ok: localRes.body.ok ?? true,
        exists: localRes.body.exists,
        isGitRepo: localRes.body.isGitRepo,
        ...(localRes.body.gitBranch !== undefined ? { gitBranch: localRes.body.gitBranch } : {}),
        ...(typeof localRes.body.error === "string" ? { error: localRes.body.error } : {}),
      }
    }
  }

  return apiFetch<CheckWorkCwdResult>(
    "/api/work/projects/check-cwd",
    { method: "POST", body: JSON.stringify({ machineId, cwd }) },
  )
}
