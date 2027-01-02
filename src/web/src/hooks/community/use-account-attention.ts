"use client"
import { communityRequestOptions } from "@/lib/community/account-cache-lifecycle"

import { useEffect, useMemo } from "react"
import { useQuery, useQueryClient, type QueryClient } from "@tanstack/react-query"
import {
  AccountAttentionSnapshotSchema,
  type AccountAttentionSnapshot,
} from "@alook/shared"
import { isAbortError } from "@/lib/errors"
import { analyticsNowMs, measureAnalyticsOperation } from "@/lib/analytics-foundation"
import { settlePendingBadgeSync } from "@/lib/community/analytics/core-message-e2e"
import {
  conversationReadRetryPolicy,
  getOfflineAwareErrorBackoffInterval,
  resetOfflineAwareErrorBackoff,
} from "@/lib/community/navigation/conversation-read"
import type { ApiRequestOptions } from "@/lib/api/client"
import { webSdk } from "@/lib/alook-sdk"
import { communityKeys } from "@/lib/query-keys"
import {
  useAttentionItems,
  useAttentionScopes,
} from "@/lib/community-db/projections"
import {
  beginCommunityCommandRevision,
  captureCommunityLiveSnapshotToken,
  assertCommunityLiveSnapshotOwnerCurrent,
  assertCommunityLiveSnapshotTokenCurrent,
  projectConfirmedAttention,
  publishAccountAttentionSnapshot,
  publishCommunityLiveSnapshot,
} from "@/lib/community-db/sync"
import {
  getCommunityDbRegistry,
  type CommunityDbRegistry,
} from "@/lib/community-db/collections"
import { projectReadCoordinatorSnapshot } from "./read-coordinator-snapshot-projection"
import { useCommunityOnlineAccount } from "./community-origin"
import { prefetchCommunityMessage, prefetchCommunityLatestMessage } from "./use-message"

class StaleAttentionReadError extends Error {
  constructor(readonly reason: "stale" | "revision" = "stale") {
    super("stale D1 attention read")
    this.name = "StaleAttentionReadError"
  }
}

const attentionReadRetryDelay = (attemptIndex: number, error: Error) =>
  error instanceof StaleAttentionReadError
    ? (error.reason === "revision" ? 0 : 50)
    : Math.min(1_000 * 2 ** attemptIndex, 30_000)

async function fetchAccountAttention(
  options: ApiRequestOptions,
  includeReadState: boolean,
  sinceReadRevision?: number,
): Promise<AccountAttentionSnapshot> {
  const response = await measureAnalyticsOperation(
    "attention.sync",
    () => webSdk.me.getAttention<AccountAttentionSnapshot & { stale?: boolean }>(
      { includeReadState, sinceReadRevision },
      options,
    ),
    { surface: "inbox" },
  )
  if (response.stale) throw new StaleAttentionReadError("stale")
  const { stale: _stale, ...payload } = response
  return AccountAttentionSnapshotSchema.parse(payload)
}

function currentReadRevision(registry: CommunityDbRegistry | null) {
  let revision = registry?.collections.readStateClock.get("account")?.revision ?? -1
  for (const row of registry?.collections.readStates.values() ?? []) revision = Math.max(revision, row.observedRevision ?? -1)
  return revision
}

function readRevisionMatches(captured: number | undefined, current: number, registry: CommunityDbRegistry | null) {
  if (captured === current) return true
  return captured === -1 && current === 0 && (registry?.collections.readStates.size ?? 0) === 0
}

type AccountAttentionQueryData = {
  loaded: boolean
  readRevision: number
  todosTruncated?: boolean
}

export function accountAttentionMatchesReadState(registry: CommunityDbRegistry) {
  const query = registry.queryClient.getQueryCache().find<AccountAttentionQueryData>({ queryKey: communityKeys.accountAttention(), exact: true })
  return query?.state.status === "success" && !query.state.isInvalidated && query.state.fetchStatus === "idle"
    && readRevisionMatches(query.state.data?.readRevision, currentReadRevision(registry), registry)
}

function hasPendingAccountAttentionReconcile(queryClient: QueryClient): boolean {
  const state = attentionReconcileStates.get(queryClient)
  return Boolean(state && (state.microtaskQueued || state.dirty || state.cooldownTimer !== null))
}

export function isAccountAttentionContiguousEligible(
  queryClient: QueryClient,
  expectedClock: number,
): boolean {
  if (hasPendingAccountAttentionReconcile(queryClient)) return false
  const query = queryClient.getQueryCache().find<AccountAttentionQueryData>({
    queryKey: communityKeys.accountAttention(),
    exact: true,
  })
  return Boolean(
    query
    && query.state.status === "success"
    && !query.state.isInvalidated
    && query.state.fetchStatus === "idle"
    && query.state.data?.loaded === true
    && query.state.data.readRevision === expectedClock
    && !query.meta?.attentionTruncated
    && !query.state.data.todosTruncated,
  )
}

export function advanceAccountAttentionReadRevisionIfContiguous(
  queryClient: QueryClient,
  expectedClock: number,
  nextRevision: number,
): boolean {
  if (!isAccountAttentionContiguousEligible(queryClient, expectedClock)) return false
  const query = queryClient.getQueryCache().find<AccountAttentionQueryData>({
    queryKey: communityKeys.accountAttention(),
    exact: true,
  })
  if (!query?.state.data) return false
  queryClient.setQueryData<AccountAttentionQueryData>(communityKeys.accountAttention(), {
    ...query.state.data,
    readRevision: nextRevision,
  })
  return true
}

const accountAttentionQueryFn = (
  queryClient: QueryClient,
  includeReadState = false,
  registry: CommunityDbRegistry | null = getCommunityDbRegistry(queryClient),
) => {
  const token = registry ? captureCommunityLiveSnapshotToken(queryClient) : null
  return async ({ signal, meta }: { signal?: AbortSignal; meta?: Record<string, unknown> } = {}) => {
    if (!token) throw new DOMException("Attention owner retired", "AbortError")
    assertCommunityLiveSnapshotOwnerCurrent(queryClient, token, signal)
    const liveToken = captureCommunityLiveSnapshotToken(queryClient)
    const requestToken = beginCommunityCommandRevision(queryClient, liveToken)
    const readRevision = currentReadRevision(token.registry)
    const requestReadState = includeReadState
      && queryClient.getQueryData(communityKeys.accountReadStateSnapshot()) === undefined
    const sinceReadRevision = requestReadState
      ? token.registry?.collections.readStateClock.get("account")?.revision
      : undefined
    const query = queryClient.getQueryCache().find({ queryKey: communityKeys.accountAttention(), exact: true })
    const fetchStartedAt = analyticsNowMs()
    if (meta) Object.assign(meta, { attentionReadRevision: readRevision, badgeSyncStartedAt: fetchStartedAt })
    const snapshot = await fetchAccountAttention(
      communityRequestOptions(queryClient, requestToken, signal),
      requestReadState,
      sinceReadRevision,
    )
    const readState = snapshot.readState
    assertCommunityLiveSnapshotTokenCurrent(queryClient, liveToken, signal)
    if (!query || queryClient.getQueryCache().get(query.queryHash) !== query) throw new DOMException("Attention query retired", "AbortError")
    const currentRevision = currentReadRevision(token.registry)
    let effectiveRevision = readRevision
    if (readState) {
      if (readState.revision < currentRevision) throw new StaleAttentionReadError("revision")
      const normalizedReadStates = readState.readStates.every((row) => row.lastReadAt != null)
        ? (readState.readStates as Array<typeof readState.readStates[number] & { lastReadAt: string }>)
        : readState.readStates.map((row) =>
            row.lastReadAt == null
              ? { ...row, lastReadAt: "" }
              : (row as typeof row & { lastReadAt: string }),
          )
      const readStatePublication = await publishCommunityLiveSnapshot(queryClient, {
        snapshot: {
          kind: "read-state",
          data: {
            ...readState,
            readStates: normalizedReadStates,
          },
        },
        proof: {
          kind: "read-state",
          token: requestToken,
          signal,
          requestGeneration: 0,
          currentRequestGeneration: 0,
          targetRevision: null,
          skipAttentionProjection: true,
        },
      })
      if (readStatePublication === "superseded") throw new StaleAttentionReadError("revision")
      projectReadCoordinatorSnapshot(queryClient, { readStates: [...token.registry!.collections.readStates.values()] })
      effectiveRevision = token.registry!.collections.readStateClock.get("account")?.revision ?? readState.revision
      queryClient.setQueryData(communityKeys.accountReadStateSnapshot(), { revision: effectiveRevision })
    } else if (!readRevisionMatches(readRevision, currentRevision, token.registry)) {
      throw new StaleAttentionReadError("revision")
    }
    if (meta) {
      meta.attentionTruncated = Boolean(snapshot.truncated)
      if (requestReadState) meta.embeddedReadState = Boolean(readState)
    }
    try {
      await publishAccountAttentionSnapshot(queryClient, {
        snapshot,
        proof: { token: requestToken, signal },
        alreadyValidated: true,
      })
      settlePendingBadgeSync(queryClient, "ok", fetchStartedAt)
    } catch (error) {
      if (readState && token.registry?.runtime.lifecycle.get().active) {
        projectConfirmedAttention(
          token.registry,
          new Set(readState.readStates.map((row) => row.channelId)),
        )
      }
      throw error
    }
    return {
      loaded: true,
      readRevision: effectiveRevision,
      todosTruncated: Boolean(snapshot.todosTruncated),
    }
  }
}

function accountAttentionOptions(
  queryClient: QueryClient,
  includeReadState = false,
  overrides?: {
    queryFn?: ReturnType<typeof accountAttentionQueryFn>
    retry?: ReturnType<typeof attentionReadRetryPolicy>
  },
) {
  const meta = queryClient.getQueryCache().find({
    queryKey: communityKeys.accountAttention(),
    exact: true,
  })?.meta ?? {}
  return {
    queryKey: communityKeys.accountAttention(),
    queryFn: overrides?.queryFn ?? accountAttentionQueryFn(queryClient, includeReadState),
    meta,
    retry: overrides?.retry ?? attentionReadRetryPolicy(queryClient),
    retryDelay: attentionReadRetryDelay,
    staleTime: 0,
  }
}

function useMemoizedAccountAttentionOptions(queryClient: QueryClient, includeReadState = false) {
  const registry = getCommunityDbRegistry(queryClient)
  const queryFn = useMemo(
    () => accountAttentionQueryFn(queryClient, includeReadState, registry),
    [includeReadState, queryClient, registry],
  )
  const retry = useMemo(() => attentionReadRetryPolicy(queryClient), [queryClient])
  return accountAttentionOptions(queryClient, includeReadState, { queryFn, retry })
}

const isPollableAttentionError = (error: unknown) => !isAbortError(error)

export function useAccountAttention(options?: {
  enabled?: boolean
  includeReadState?: boolean
  observeProjection?: boolean
}) {
  const queryClient = useQueryClient()
  const onlineAccount = useCommunityOnlineAccount()
  const observeProjection = options?.observeProjection ?? true
  const enabled = (options?.enabled ?? true) && onlineAccount
  useEffect(() => {
    if (!enabled || typeof window === "undefined") return
    const handleOnline = () => {
      const key = communityKeys.accountAttention()
      const cached = queryClient.getQueryCache().find({ queryKey: key, exact: true })
      resetOfflineAwareErrorBackoff(cached)
      if (cached && cached.state.status === "error" && isPollableAttentionError(cached.state.error)) {
        void queryClient.refetchQueries({ queryKey: key, exact: true }, { cancelRefetch: false })
      }
    }
    window.addEventListener("online", handleOnline)
    return () => window.removeEventListener("online", handleOnline)
  }, [enabled, queryClient])
  const scopes = useAttentionScopes(observeProjection)
  const items = useAttentionItems(observeProjection)
  const query = useQuery({
    ...useMemoizedAccountAttentionOptions(queryClient, options?.includeReadState ?? false),
    staleTime: () => {
      const registry = getCommunityDbRegistry(queryClient)
      return registry && accountAttentionMatchesReadState(registry) ? Infinity : 0
    },
    enabled,
    refetchOnMount: () => {
      const registry = getCommunityDbRegistry(queryClient)
      return !registry || !accountAttentionMatchesReadState(registry)
    },
    refetchInterval: query => getOfflineAwareErrorBackoffInterval(query, isPollableAttentionError),
  })
  const hasEmbeddedReadState = Boolean(
    queryClient.getQueryData(communityKeys.accountReadStateSnapshot()) !== undefined
    || queryClient.getQueryCache().find({ queryKey: communityKeys.accountAttention(), exact: true })?.meta?.embeddedReadState,
  )
  return { ...query, scopes, items, hasEmbeddedReadState }
}

/**
 * Read-only observer for consumers. The shell owns the sole enabled transport;
 * every visible attention surface observes that query plus the canonical rows.
 */
export function useAccountAttentionProjection() {
  const queryClient = useQueryClient()
  const scopes = useAttentionScopes()
  const items = useAttentionItems()
  const query = useQuery({
    ...useMemoizedAccountAttentionOptions(queryClient),
    enabled: false,
  })
  return { ...query, scopes, items }
}

export async function reconcileAccountAttention(
  registry: CommunityDbRegistry,
) {
  const client = registry.queryClient, token = captureCommunityLiveSnapshotToken(client)
  const query = client.getQueryCache().find({ queryKey: communityKeys.accountAttention(), exact: true })
  resetOfflineAwareErrorBackoff(query)
  const inFlightRevision = typeof query?.meta?.attentionReadRevision === "number" ? query.meta.attentionReadRevision : undefined
  if (query?.state.fetchStatus === "fetching" && !readRevisionMatches(inFlightRevision, currentReadRevision(registry), registry)) {
    await client.cancelQueries({ queryKey: communityKeys.accountAttention(), exact: true })
    assertCommunityLiveSnapshotTokenCurrent(client, token, undefined)
    const completed = client.getQueryState<{ loaded: boolean; readRevision: number; todosTruncated?: boolean }>(communityKeys.accountAttention())
    if (completed && !completed.isInvalidated && accountAttentionMatchesReadState(registry)) return completed.data!
  }
  const snapshot = await registry.queryClient.query({
    ...accountAttentionOptions(registry.queryClient),
    retry: (failures, error) => error instanceof StaleAttentionReadError && failures < 3,
    select: undefined,
  })
  return snapshot
}

function attentionReadRetryPolicy(queryClient: QueryClient) {
  const key = communityKeys.accountAttention()
  const retry = conversationReadRetryPolicy(queryClient.defaultQueryOptions({ queryKey: key }).retry)
  return (failures: number, error: Error) => {
    const shouldRetry = error instanceof StaleAttentionReadError ? failures < 3 : retry(failures, error)
    if (!shouldRetry && !isAbortError(error)) {
      const startedAt = queryClient.getQueryCache().find({ queryKey: key, exact: true })?.meta?.badgeSyncStartedAt
      settlePendingBadgeSync(queryClient, "error", typeof startedAt === "number" ? startedAt : undefined)
    }
    return shouldRetry
  }
}

const DEFAULT_ATTENTION_RECONCILE_DEBOUNCE_MS = 250

type AttentionReconcileSchedulerState = {
  microtaskQueued: boolean
  cooldownTimer: ReturnType<typeof setTimeout> | null
  dirty: boolean
  unsubscribe: (() => void) | null
  inFlightPrefetches: Set<string>
  latestToken: ReturnType<typeof captureCommunityLiveSnapshotToken> | null
}

const attentionReconcileStates = new WeakMap<QueryClient, AttentionReconcileSchedulerState>()

function getAttentionReconcileState(queryClient: QueryClient): AttentionReconcileSchedulerState {
  let state = attentionReconcileStates.get(queryClient)
  if (!state) {
    state = {
      microtaskQueued: false,
      cooldownTimer: null,
      dirty: false,
      unsubscribe: null,
      inFlightPrefetches: new Set(),
      latestToken: null,
    }
    attentionReconcileStates.set(queryClient, state)
  }
  return state
}

function clearAttentionScheduler(state: AttentionReconcileSchedulerState) {
  state.microtaskQueued = false
  state.dirty = false
  if (state.cooldownTimer !== null) {
    clearTimeout(state.cooldownTimer)
    state.cooldownTimer = null
  }
  state.unsubscribe?.()
  state.unsubscribe = null
}

function deferUntilAttentionIdle(queryClient: QueryClient, state: AttentionReconcileSchedulerState): boolean {
  const query = queryClient.getQueryCache().find({ queryKey: communityKeys.accountAttention(), exact: true })
  if (query?.state.fetchStatus !== "fetching") return false
  state.dirty = true
  if (!state.unsubscribe) {
    state.unsubscribe = queryClient.getQueryCache().subscribe((event) => {
      if (event.query.queryHash !== query.queryHash || event.query.state.fetchStatus !== "idle") return
      state.unsubscribe?.()
      state.unsubscribe = null
      if (!state.dirty || state.cooldownTimer !== null) return
      state.dirty = false
      dispatchAccountAttentionReconcile(queryClient, state)
    })
  }
  return true
}

function enqueueAttentionPrefetch(state: AttentionReconcileSchedulerState, key: string, run: () => Promise<unknown>) {
  if (state.inFlightPrefetches.has(key)) return
  state.inFlightPrefetches.add(key)
  void run().catch(() => undefined).finally(() => state.inFlightPrefetches.delete(key))
}

function dispatchAccountAttentionReconcile(queryClient: QueryClient, state: AttentionReconcileSchedulerState) {
  const registry = getCommunityDbRegistry(queryClient)
  if (!registry?.runtime.lifecycle.get().active || !state.latestToken) {
    clearAttentionScheduler(state)
    return
  }
  try {
    assertCommunityLiveSnapshotTokenCurrent(queryClient, state.latestToken, undefined)
  } catch {
    clearAttentionScheduler(state)
    return
  }

  if (deferUntilAttentionIdle(queryClient, state)) return

  state.dirty = false
  state.cooldownTimer = setTimeout(() => {
    state.cooldownTimer = null
    if (!state.dirty) return
    dispatchAccountAttentionReconcile(queryClient, state)
  }, DEFAULT_ATTENTION_RECONCILE_DEBOUNCE_MS)

  void queryClient.invalidateQueries(
    { queryKey: communityKeys.accountAttention(), exact: true, refetchType: "active" },
    { cancelRefetch: false },
  ).catch(() => undefined)
}

export function scheduleAccountAttentionReconcile(queryClient: QueryClient, message?: { channelId?: string; messageId?: string }) {
  const registry = getCommunityDbRegistry(queryClient)
  if (!registry?.runtime.lifecycle.get().active) return
  const state = getAttentionReconcileState(queryClient)
  state.latestToken = captureCommunityLiveSnapshotToken(queryClient)

  if (message?.messageId) {
    enqueueAttentionPrefetch(state, `m:${message.messageId}`, () =>
      prefetchCommunityMessage(queryClient, message.messageId!, { channelId: message.channelId }),
    )
  } else if (message?.channelId) {
    enqueueAttentionPrefetch(state, `c:${message.channelId}`, () =>
      prefetchCommunityLatestMessage(queryClient, message.channelId!),
    )
  }

  if (state.microtaskQueued) return
  if (state.cooldownTimer !== null) {
    state.dirty = true
    return
  }
  if (deferUntilAttentionIdle(queryClient, state)) return

  state.microtaskQueued = true
  queueMicrotask(() => {
    state.microtaskQueued = false
    dispatchAccountAttentionReconcile(queryClient, state)
  })
}
