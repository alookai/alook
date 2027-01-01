"use client"
import { captureCommunityLiveSnapshotToken, assertCommunityLiveSnapshotTokenCurrent } from "@/lib/community-db/sync"
import { getCommunityDbRegistry } from "@/lib/community-db/collections"
import { withCommunityCollectionWrites } from "@/lib/community-db/write"
import { bindCommunityTransport, useCommunityRuntime, type CommunityRuntime } from "@/stores/community/runtime"
import { recordClientErrorBreadcrumb } from "@/lib/client-errors"
import { useCallback, useEffect, useLayoutEffect, useMemo, useRef } from "react"
import { useQueryClient } from "@tanstack/react-query"
import { cancelMessageRepairs } from "@/lib/community/messages/message-reconcile"
import { useCommunityOnlineAccount } from "./community-origin"
import {
  useUserWs,
  type UserWsConnectionPhase,
} from "@/hooks/use-user-ws"

import {
  consumeReconnectBoundaryForegroundRuns,
  recordForegroundRun,
} from "@/lib/community/ws/foreground-reconcile-runs"
import {
  noteCommunityWsDisconnect,
  reconcileActiveBotTaskAndMarkQueries,
  reconcileCommunityForeground,
  reconcileCommunityWsReconnect,
  reconcileFocusedCommunityMessages,
  recoverErroredActiveCommunityQueries,
} from "@/lib/community/ws/reconnect"
import {
  dispatchCommunityWsEvent,
  dispatchCommunityWsEvents,
} from "@/lib/community/ws/registry"
import { reconcileAccountReadState } from "@/lib/community/ws/read-state-reconciliation"
import { resumeReadCoordinator } from "@/hooks/community/read-coordinator"
import type {
  CommunityWsDispatchContext,
  CommunityWsSubscription,
  UseCommunityWsOptions,
} from "@/lib/community/ws/handler-context"
import {
  COMMUNITY_BOT_RUNTIME_RESYNC_EVENT,
  COMMUNITY_CONTRACT_VERSION,
  COMMUNITY_FOCUS_SET_EVENT,
  decodeCommunityBrowserEvent,
  communityBrowserEventBatchType,
  admitCommunityBrowserEventBatch,
  isCommunityBrowserEventBatchCandidate,
  isCommunityEventType,
  TYPING_INDICATOR_THROTTLE_MS,
  type AgentInterruptRequest,
  type CommunityBotRuntimeResyncFrame,
  type CommunityFocusSetFrame,
  type CommunityWsEvent,
  type CommunityContract,
} from "@alook/shared"
import {
  createCommunityWsConnectionStatusController,
  type CommunityWsConnectionStatusController,
} from "@/lib/community/ws/connection-status"
import { ANALYTICS_CONSENT_CHANGE_EVENT } from "@/lib/analytics-consent"
import { drainCommunityFunnelEvents, drainInvitedHumanJoined } from "@/lib/community/funnel-analytics"

export type {
  CommunityWsSubscription,
  UseCommunityWsOptions,
} from "@/lib/community/ws/handler-context"

function hasCommunityFunnelTrigger(events: readonly CommunityWsEvent[]) {
  return events.some((event) => event.type === "community:machine.status"
    || event.type === "community:member.join")
}

function hasQualifyingOwnedBotReplyMessage(
  events: readonly CommunityWsEvent[],
  viewerUserId: string | null,
) {
  return events.some((event) => {
    if (event.type !== "community:message.create") return false
    const msg = event.message
    if (msg.type !== "chat" && msg.type !== "question") return false
    if (msg.approval || msg.botCreation || msg.serverSetup || msg.botTrigger) return false
    const author = event.profiles.find((profile) => profile.id === msg.authorId)
    if (!author || author.kind !== "bot") return false
    if (viewerUserId && author.ownerUserId !== undefined) {
      return author.ownerUserId === viewerUserId
    }
    return true
  })
}

export function communityWsSubscribe(
  runtime: CommunityRuntime,
  target: Pick<CommunityWsSubscription, "channelId" | "dmConversationId">,
) {
  runtime.ui.actions.subscribe(target)
}

export function communityWsUnsubscribe(runtime: CommunityRuntime) {
  runtime.ui.actions.unsubscribe()
}

export function communityWsClaimSecondaryChannel(runtime: CommunityRuntime, owner: symbol, channelId: string) {
  runtime.ui.actions.claimSecondaryChannel(owner, channelId)
}

export function communityWsReleaseSecondaryChannel(runtime: CommunityRuntime, owner: symbol) {
  runtime.ui.actions.releaseSecondaryChannel(owner)
}

export function communityWsInterruptAgent(runtime: CommunityRuntime, agentId: string): boolean {
  if (!runtime.lifecycle.get().active || !runtime.transport.send || !agentId) return false
  runtime.transport.send({
    type: "agent:interrupt",
    agentId,
  } satisfies AgentInterruptRequest)
  return true
}

/**
 * Send a typing indicator. Client-side debounced at 8s per channelId (a DM is
 * a channel now, so its id is a channelId too). If no WS is connected, the
 * call is a no-op — subsequent connections don't retroactively fire missed
 * typings.
 */
export function communityWsSendTyping(runtime: CommunityRuntime, target: { channelId: string }) {
  if (!runtime.lifecycle.get().active) return
  const key = target.channelId
  if (!key) return
  const send = runtime.transport.send
  if (!send) return

  const now = Date.now()
  const map = runtime.ui.get().lastTypingSent
  const lastSent = map.get(key) || 0
  if (now - lastSent < TYPING_INDICATOR_THROTTLE_MS) return

  map.set(key, now)
  send({ type: "community:typing.start", channelId: key })
}

export function communityWsEndTyping(runtime: CommunityRuntime, target: { channelId: string }) {
  if (!runtime.lifecycle.get().active) return
  const key = target.channelId
  if (!key) return
  const hadActiveBurst = runtime.ui.get().lastTypingSent.delete(key)
  if (hadActiveBurst) runtime.transport.send?.({ type: "community:typing.stop", channelId: key })
}

export function useCommunityWs(options?: UseCommunityWsOptions): void {
  const runtime = useCommunityRuntime()
  const queryClient = useQueryClient()
  const onlineAccount = useCommunityOnlineAccount()
  const reconnectTransportRef = useRef<() => void>(() => undefined)
  const connectionControllerRef = useRef<CommunityWsConnectionStatusController | null>(null)
  const getConnectionController = useCallback(() => {
    if (connectionControllerRef.current === null) {
      connectionControllerRef.current = createCommunityWsConnectionStatusController({
        publish: runtime.ws.actions.setConnectionStatus,
        reconnectTransport: () => reconnectTransportRef.current(),
      })
    }
    return connectionControllerRef.current
  }, [runtime.ws.actions.setConnectionStatus])
  const handleConnectionStateChange = useCallback((phase: UserWsConnectionPhase) => {
    if (phase === "suspended" || phase === "offline") void cancelMessageRepairs(queryClient)
    getConnectionController().handlePhase(phase)
  }, [getConnectionController, queryClient])
  useEffect(() => {
    const unsubscribe = queryClient.getQueryCache().subscribe(() => {
      void cancelMessageRepairs(queryClient, true)
    })
    return () => { unsubscribe(); void cancelMessageRepairs(queryClient) }
  }, [queryClient])
  const viewerUserIdRef = useRef<string | null>(options?.viewerUserId ?? null)
  const viewerUserId = options?.viewerUserId ?? null
  const viewToken = useMemo(() => ({ queryClient, runtime, viewerUserId }), [queryClient, runtime, viewerUserId])
  const activeViewRef = useRef<typeof viewToken | null>(null)
  const firstAgentReplyDrainedRef = useRef(false)
  const firstAgentReplyEpochRef = useRef(0)
  const hasDisconnectedRef = useRef(false)
  const networkChangeInFlightRef = useRef<Promise<void> | null>(null)
  const deferInitialReadState = Boolean(options?.deferInitialReadStateToAttention)
  const deferInitialReadStateRef = useRef(deferInitialReadState)

  useLayoutEffect(() => {
    viewerUserIdRef.current = viewerUserId
    activeViewRef.current = viewToken
    deferInitialReadStateRef.current = deferInitialReadState
    firstAgentReplyDrainedRef.current = false
    firstAgentReplyEpochRef.current += 1
    hasDisconnectedRef.current = false
    networkChangeInFlightRef.current = null
    return () => {
      networkChangeInFlightRef.current = null
      if (activeViewRef.current === viewToken) activeViewRef.current = null
    }
  }, [deferInitialReadState, viewerUserId, viewToken])

  const handleMessage = useCallback(
    async (msg: { type: string;[key: string]: unknown }, assertAdmissionCurrent?: () => void, contract: CommunityContract = COMMUNITY_CONTRACT_VERSION) => {
      if (!msg.type.startsWith("community:")) return
      if (activeViewRef.current !== viewToken || !runtime.lifecycle.get().active) return
      try { getCommunityDbRegistry(queryClient)!.assertOnlineAccount() } catch { return }
      const communityStore = runtime.ui
      const sub = communityStore.get().subscription
      const wsStore = runtime.ws
      let machineBecameOnline = false
      const matchesFocus = (e: { channelId?: string }): boolean => {
        if (!e.channelId) return false
        return e.channelId === sub.channelId
          || e.channelId === sub.secondaryChannelId
          || e.channelId === sub.dmConversationId
      }
      const context = (
        deliveryMode: "single" | "batch",
      ): CommunityWsDispatchContext => ({
        contract,
        deliveryMode,
        queryClient,
        communityStore,
        wsStore,
        sub,
        viewerUserIdRef,
        matchesFocus,
        onMachineOnline: () => { machineBecameOnline = true },
      })
      const reconcileAfterBatchFailure = (
        reason: "digest-conflict" | "projection-failed",
      ) => {
        consumeReconnectBoundaryForegroundRuns(queryClient, ["cached-read-state"])
        void reconcileCommunityWsReconnect(
          queryClient,
          0,
        ).catch(() => {
          console.warn("[ws] batch reconciliation failed", {
            event: "community_ws_batch_reconciliation_failed",
            reason,
          })
        })
      }

      if (isCommunityBrowserEventBatchCandidate(msg)) {
        if (msg.type !== communityBrowserEventBatchType(contract)) {

          return
        }
        const token = captureCommunityLiveSnapshotToken(queryClient)
        const admission = admitCommunityBrowserEventBatch(msg)
        const decoded = admission instanceof Promise ? await admission : admission
        try { assertAdmissionCurrent?.(); assertCommunityLiveSnapshotTokenCurrent(queryClient, token, undefined) } catch { return }
        if (activeViewRef.current !== viewToken || !runtime.lifecycle.get().active) return
        if (!decoded.ok) {
          const reason = decoded.reason === "oversized" ? "oversized" : "invalid-payload"
          const metadata = {
            reason,
            type: msg.type,
            ...(decoded.byteLength === undefined ? {} : { byteCount: decoded.byteLength }),
          } as const
          console.warn("[ws] frame dropped", {
            event: "community_ws_frame_dropped",
            ...metadata,
          })

          return
        }
        const operationStatus = runtime.ws.actions.observeDeliveryOperation(
          decoded.batch.operationId,
          decoded.batch.operationDigest,
        )
        if (operationStatus === "duplicate") return
        if (operationStatus === "conflict") {
          console.warn("[ws] delivery operation digest conflict", {
            event: "community_ws_delivery_operation_conflict",
            operationId: decoded.batch.operationId,
            operationDigest: decoded.batch.operationDigest,
            eventCount: decoded.events.length,
          })
          reconcileAfterBatchFailure("digest-conflict")
          return
        }
        try {
          const publication = dispatchCommunityWsEvents(
            decoded.events,
            context("batch"),
          )
          if (publication) await publication
        } catch {
          console.warn("[ws] delivery operation projection failed", {
            event: "community_ws_delivery_operation_projection_failed",
            operationId: decoded.batch.operationId,
            operationDigest: decoded.batch.operationDigest,
            eventCount: decoded.events.length,
          })
          reconcileAfterBatchFailure("projection-failed")
          return
        }
        // Complete dedup only after every child projected successfully. The
        // first valid frame already locked operationId -> digest above, so a
        // conflicting digest fails closed even while this operation remains
        // observed but incomplete/retryable after a projection failure.
        // Browser projections are not rollback-capable: a later child can
        // throw after an earlier child updated a canonical collection or overlay.
        // Keeping the failed operation locked but incomplete lets the
        // identical bundle retry, so idempotent child projections can finish
        // converging even when authoritative reconnect reconciliation fails.
        runtime.ws.actions.completeDeliveryOperation(
          decoded.batch.operationId,
          decoded.batch.operationDigest,
        )
        if (machineBecameOnline || hasCommunityFunnelTrigger(decoded.events)) {
          if (machineBecameOnline) {
            firstAgentReplyDrainedRef.current = false
            firstAgentReplyEpochRef.current += 1
          }
          void drainCommunityFunnelEvents(runtime.lifecycle)
          void drainInvitedHumanJoined(runtime.lifecycle)
        } else if (!firstAgentReplyDrainedRef.current && hasQualifyingOwnedBotReplyMessage(decoded.events, viewerUserIdRef.current)) {
          const drainGeneration = runtime.lifecycle.get().generation
          const drainEpoch = firstAgentReplyEpochRef.current
          void drainCommunityFunnelEvents(runtime.lifecycle, {
            onResult: (succeeded) => {
              if (
                succeeded
                && activeViewRef.current === viewToken
                && runtime.lifecycle.get().generation === drainGeneration
                && firstAgentReplyEpochRef.current === drainEpoch
              ) {
                firstAgentReplyDrainedRef.current = true
              }
            },
          })
        }
        return
      }

      const decoded = decodeCommunityBrowserEvent(msg, contract)
      if (!decoded.ok) {
        const metadata = {
          reason: decoded.reason,
          type: isCommunityEventType(msg.type) ? msg.type : "unknown",
        } as const
        console.warn("[ws] frame dropped", {
          event: "community_ws_frame_dropped",
          ...metadata,
        })

        return
      }
      await dispatchCommunityWsEvent(decoded.event, context("single"))
      if (machineBecameOnline || hasCommunityFunnelTrigger([decoded.event])) {
        if (machineBecameOnline) {
          firstAgentReplyDrainedRef.current = false
          firstAgentReplyEpochRef.current += 1
        }
        void drainCommunityFunnelEvents(runtime.lifecycle)
        void drainInvitedHumanJoined(runtime.lifecycle)
      } else if (!firstAgentReplyDrainedRef.current && hasQualifyingOwnedBotReplyMessage([decoded.event], viewerUserIdRef.current)) {
        const drainGeneration = runtime.lifecycle.get().generation
        const drainEpoch = firstAgentReplyEpochRef.current
        void drainCommunityFunnelEvents(runtime.lifecycle, {
          onResult: (succeeded) => {
            if (
              succeeded
              && activeViewRef.current === viewToken
              && runtime.lifecycle.get().generation === drainGeneration
              && firstAgentReplyEpochRef.current === drainEpoch
            ) {
              firstAgentReplyDrainedRef.current = true
            }
          },
        })
      }
    },
    [queryClient, runtime.lifecycle, runtime.ui, runtime.ws, viewToken],
  )

  const authenticatedRef = useRef(false)
  const lastSentFocusKeyRef = useRef<string | null>(null)
  const sendRef = useRef<(msg: object) => void>(() => undefined)

  const publishFocus = useCallback((force = false) => {
    if (!authenticatedRef.current || activeViewRef.current !== viewToken || !runtime.lifecycle.get().active) return
    try { getCommunityDbRegistry(queryClient)!.assertOnlineAccount() } catch { return }
    const ui = runtime.ui.get()
    const serverId = ui.currentServerId ?? null
    const channelIds = Array.from(new Set(
      [ui.subscription.channelId, ui.subscription.secondaryChannelId, ui.subscription.dmConversationId]
        .filter((id): id is string => Boolean(id)),
    )).slice(0, 4)
    const key = `${serverId ?? ""}|${channelIds.join(",")}`
    if (!force && lastSentFocusKeyRef.current === key) return
    lastSentFocusKeyRef.current = key
    sendRef.current({
      type: COMMUNITY_FOCUS_SET_EVENT,
      serverId,
      channelIds,
      schemaVersion: COMMUNITY_CONTRACT_VERSION,
    } satisfies CommunityFocusSetFrame)
  }, [queryClient, runtime.lifecycle, runtime.ui, viewToken])

  const handleDisconnect = useCallback(() => {
    authenticatedRef.current = false
    hasDisconnectedRef.current = true
    lastSentFocusKeyRef.current = null
    noteCommunityWsDisconnect(queryClient)
    runtime.ws.actions.markAccessDisconnected()
  }, [queryClient, runtime.ws.actions])

  const handleReconnect = useCallback(async ({ reconnectDurationMs }: { reconnectDurationMs: number }) => {
    if (activeViewRef.current !== viewToken || !runtime.lifecycle.get().active) return
    resumeReadCoordinator(queryClient)
    await reconcileCommunityWsReconnect(queryClient, reconnectDurationMs, { viewerUserId: viewerUserIdRef.current })
  }, [queryClient, runtime.lifecycle, viewToken])
  const handleAuthenticated = useCallback(async () => {
    if (activeViewRef.current !== viewToken || !runtime.lifecycle.get().active) return
    authenticatedRef.current = true
    const isReconnect = hasDisconnectedRef.current
    hasDisconnectedRef.current = false
    lastSentFocusKeyRef.current = null
    publishFocus(true)
    void drainCommunityFunnelEvents(runtime.lifecycle)
    void drainInvitedHumanJoined(runtime.lifecycle)
    runtime.ws.actions.markAccessConnected()
    resumeReadCoordinator(queryClient)
    const viewerId = viewerUserIdRef.current
    const registry = getCommunityDbRegistry(queryClient)
    const presenceTask = viewerId && registry
      ? withCommunityCollectionWrites(registry, () => runtime.ws.actions.setPresence(viewerId, "online"))
      : null
    const readStateTask = isReconnect || !deferInitialReadStateRef.current
      ? recordForegroundRun(queryClient, "cached-read-state", "cached-read-state", async () => {
          if (presenceTask) await presenceTask
          await reconcileAccountReadState(queryClient)
        })
      : null
    if (readStateTask) await readStateTask
    else if (presenceTask) await presenceTask
  }, [publishFocus, queryClient, runtime.ws.actions, runtime.lifecycle, viewToken])
  const isCurrentActiveViewer = useCallback(
    () => activeViewRef.current === viewToken && runtime.lifecycle.get().active
      && viewerUserIdRef.current === viewerUserId
      && (viewerUserId === null || runtime.ws.get().profileViewerId === viewerUserId),
    [runtime.lifecycle, runtime.ws, viewerUserId, viewToken],
  )
  const reconcileInitialMessages = useCallback(async () => {
    if (!isCurrentActiveViewer()) return
    await Promise.allSettled([
      reconcileFocusedCommunityMessages(queryClient, undefined, "newest"),
      recoverErroredActiveCommunityQueries(queryClient),
    ])
  }, [isCurrentActiveViewer, queryClient])
  const sendBotRuntimeResync = useCallback(() => {
    sendRef.current({
      type: COMMUNITY_BOT_RUNTIME_RESYNC_EVENT,
      schemaVersion: COMMUNITY_CONTRACT_VERSION,
    } satisfies CommunityBotRuntimeResyncFrame)
  }, [])
  const reconcileForeground = useCallback((info?: { willReconnect?: boolean }) => {
    if (!isCurrentActiveViewer()) return
    if (authenticatedRef.current && !info?.willReconnect) {
      sendBotRuntimeResync()
    }
    recordClientErrorBreadcrumb("ws:reconcile")
    return reconcileCommunityForeground(queryClient)
  }, [isCurrentActiveViewer, queryClient, sendBotRuntimeResync])
  const handleNetworkChange = useCallback((info?: { willReconnect?: boolean }) => {
    if (!isCurrentActiveViewer()) return
    if (networkChangeInFlightRef.current) return networkChangeInFlightRef.current
    let tracked: Promise<void> | null = null
    const run = (async () => {
      if (authenticatedRef.current && !info?.willReconnect) {
        sendBotRuntimeResync()
      }
      recordClientErrorBreadcrumb("ws:reconcile:net")
      const wedgedQueries = new Set(
        queryClient
          .getQueryCache()
          .findAll({ fetchStatus: "fetching", type: "active" })
          .filter((query) => query.queryKey.at(-1) !== "reconcile"),
      )
      await queryClient.cancelQueries({ fetchStatus: "fetching" })
      if (!isCurrentActiveViewer()) return
      const foregroundPromise = info?.willReconnect
        ? Promise.resolve()
        : reconcileCommunityForeground(queryClient)
      const refetchWedged = wedgedQueries.size > 0
        ? queryClient.refetchQueries(
            {
              type: "active",
              predicate: (query) =>
                wedgedQueries.has(query)
                && query.state.fetchStatus === "idle"
                && queryClient.isFetching({ queryKey: [...query.queryKey, "reconcile"] }) === 0,
            },
            { cancelRefetch: false },
          )
        : undefined
      const [foregroundResult] = await Promise.allSettled([foregroundPromise, refetchWedged])
      if (foregroundResult.status === "rejected") throw foregroundResult.reason
    })()
    tracked = run.finally(() => {
      if (networkChangeInFlightRef.current === tracked) {
        networkChangeInFlightRef.current = null
      }
    })
    networkChangeInFlightRef.current = tracked
    return tracked
  }, [isCurrentActiveViewer, queryClient, sendBotRuntimeResync])
  const handleValidated = useCallback(() => {
    if (!isCurrentActiveViewer() || !authenticatedRef.current) return
    sendBotRuntimeResync()
    void reconcileActiveBotTaskAndMarkQueries(queryClient)
  }, [isCurrentActiveViewer, queryClient, sendBotRuntimeResync])
  const { send, reconnectNow } = useUserWs(handleMessage, {
    viewerUserId: onlineAccount ? viewerUserId : null,
    communityContract: options?.communityContract,
    onReconnect: handleReconnect,
    onDisconnect: handleDisconnect,
    onAuthenticated: handleAuthenticated,
    onInitialAuthenticated: reconcileInitialMessages,
    onForeground: reconcileForeground,
    onNetworkChange: handleNetworkChange,
    onValidated: handleValidated,
    onConnectionStateChange: handleConnectionStateChange,
  })
  useLayoutEffect(() => {
    sendRef.current = send
  }, [send])
  useEffect(() => {
    const subscription = runtime.ui.subscribe(() => {
      publishFocus(false)
    })
    return () => {
      subscription.unsubscribe()
    }
  }, [publishFocus, runtime.ui])
  useEffect(() => {
    reconnectTransportRef.current = reconnectNow
  }, [reconnectNow])

  useEffect(() => {
    const drain = () => {
      void drainCommunityFunnelEvents(runtime.lifecycle)
      void drainInvitedHumanJoined(runtime.lifecycle)
    }
    window.addEventListener(ANALYTICS_CONSENT_CHANGE_EVENT, drain)
    return () => window.removeEventListener(ANALYTICS_CONSENT_CHANGE_EVENT, drain)
  }, [runtime.lifecycle])

  useEffect(() => bindCommunityTransport(runtime, (message) => {
    try { getCommunityDbRegistry(queryClient)!.assertOnlineAccount() } catch { return }
    send(message)
  }), [queryClient, send, runtime])

  useEffect(() => {
    const controller = getConnectionController()
    const retry = () => controller.reconnectNow()
    runtime.ws.actions.bindReconnectNow(retry)
    return () => {
      controller.dispose()
      if (connectionControllerRef.current === controller) {
        connectionControllerRef.current = null
      }
      if (runtime.ws.get().reconnectNow === retry) {
        runtime.ws.actions.bindReconnectNow(() => undefined)
        runtime.ws.actions.setConnectionStatus("connected")
      }
    }
  }, [getConnectionController, runtime.ws, runtime.ws.actions])

}
