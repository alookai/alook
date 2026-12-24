"use client"
import { communityRequestOptions } from "@/lib/community/account-cache-lifecycle"

import { useQuery, useQueryClient, type QueryClient } from "@tanstack/react-query"
import {
  AccountAttentionSnapshotSchema,
  COMMUNITY_CONTRACT_HEADER,
  COMMUNITY_INBOX_CONTEXT_HEADER,
  COMMUNITY_RESOURCE_CONTRACT_VERSION,
  type AccountAttentionSnapshot,
} from "@alook/shared"
import { isAbortError } from "@/lib/errors"
import { measureAnalyticsOperation } from "@/lib/analytics-foundation"
import { conversationReadRetryPolicy } from "@/lib/community/navigation/conversation-read"
import { apiFetch, type ApiRequestOptions } from "@/lib/api/client"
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

function attentionRequestUrl(includeReadState: boolean, sinceReadRevision: number | undefined): string {
  if (!includeReadState) return "/api/community/users/me/attention"
  const params = new URLSearchParams({ includeReadState: "1" })
  if (typeof sinceReadRevision === "number" && sinceReadRevision > 0) {
    params.set("sinceReadRevision", String(sinceReadRevision))
  }
  return `/api/community/users/me/attention?${params.toString()}`
}

async function fetchAccountAttention(
  options: ApiRequestOptions,
  includeReadState: boolean,
  sinceReadRevision?: number,
): Promise<AccountAttentionSnapshot> {
  const headers = new Headers(options.headers)
  headers.set(COMMUNITY_CONTRACT_HEADER, String(COMMUNITY_RESOURCE_CONTRACT_VERSION))
  headers.set(COMMUNITY_INBOX_CONTEXT_HEADER, "1")
  const response = await measureAnalyticsOperation(
    "attention.sync",
    () => apiFetch<AccountAttentionSnapshot & { stale?: boolean }>(
      attentionRequestUrl(includeReadState, sinceReadRevision),
      { ...options, headers },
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

const accountAttentionQueryFn = (queryClient: QueryClient, includeReadState = false) => {
  const token = getCommunityDbRegistry(queryClient) ? captureCommunityLiveSnapshotToken(queryClient) : null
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
    if (meta) meta.attentionReadRevision = readRevision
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
      const readStatePublication = await publishCommunityLiveSnapshot(queryClient, {
        snapshot: {
          kind: "read-state",
          data: {
            ...readState,
            readStates: readState.readStates.map((row) => ({ ...row, lastReadAt: row.lastReadAt ?? "" })),
          },
        },
        proof: { kind: "read-state", token: requestToken, signal, requestGeneration: 0, currentRequestGeneration: 0, targetRevision: null },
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
    await publishAccountAttentionSnapshot(queryClient, { snapshot, proof: { token: requestToken, signal }, alreadyValidated: true })
    return {
      loaded: true,
      readRevision: effectiveRevision,
      todosTruncated: Boolean(snapshot.todosTruncated),
    }
  }
}

function accountAttentionOptions(queryClient: QueryClient, includeReadState = false) {
  const meta = queryClient.getQueryCache().find({ queryKey: communityKeys.accountAttention(), exact: true })?.meta ?? {}
  return {
    queryKey: communityKeys.accountAttention(),
    queryFn: accountAttentionQueryFn(queryClient, includeReadState),
    meta,
    retry: attentionReadRetryPolicy(queryClient),
    retryDelay: attentionReadRetryDelay,
    staleTime: 0,
  }
}

export function useAccountAttention(options?: { enabled?: boolean; includeReadState?: boolean }) {
  const queryClient = useQueryClient()
  const onlineAccount = useCommunityOnlineAccount()
  const scopes = useAttentionScopes()
  const items = useAttentionItems()
  const query = useQuery({
    ...accountAttentionOptions(queryClient, options?.includeReadState ?? false),
    staleTime: () => {
      const registry = getCommunityDbRegistry(queryClient)
      return registry && accountAttentionMatchesReadState(registry) ? Infinity : 0
    },
    enabled: (options?.enabled ?? true) && onlineAccount,
    refetchOnMount: () => {
      const registry = getCommunityDbRegistry(queryClient)
      return !registry || !accountAttentionMatchesReadState(registry)
    },
    refetchInterval: query => query.state.status === "error" && !isAbortError(query.state.error) ? 5_000 : false,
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
    ...accountAttentionOptions(queryClient),
    enabled: false,
  })
  return { ...query, scopes, items }
}

export async function reconcileAccountAttention(
  registry: CommunityDbRegistry,
) {
  const client = registry.queryClient, token = captureCommunityLiveSnapshotToken(client)
  const query = client.getQueryCache().find({ queryKey: communityKeys.accountAttention(), exact: true })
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
  const retry = conversationReadRetryPolicy(queryClient.defaultQueryOptions({ queryKey: communityKeys.accountAttention() }).retry)
  return (failures: number, error: Error) => error instanceof StaleAttentionReadError ? failures < 3 : retry(failures, error)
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

  const query = queryClient.getQueryCache().find({ queryKey: communityKeys.accountAttention(), exact: true })
  if (query?.state.fetchStatus === "fetching") {
    state.dirty = true
    if (!state.unsubscribe) {
      state.unsubscribe = queryClient.getQueryCache().subscribe((event) => {
        if (event.query.queryHash !== query.queryHash) return
        if (event.query.state.fetchStatus !== "idle") return
        state.unsubscribe?.()
        state.unsubscribe = null
        if (!state.dirty || state.cooldownTimer !== null) return
        state.dirty = false
        dispatchAccountAttentionReconcile(queryClient, state)
      })
    }
    return
  }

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
    const key = `m:${message.messageId}`
    if (!state.inFlightPrefetches.has(key)) {
      state.inFlightPrefetches.add(key)
      void prefetchCommunityMessage(queryClient, message.messageId, { channelId: message.channelId })
        .catch(() => undefined)
        .finally(() => state.inFlightPrefetches.delete(key))
    }
  } else if (message?.channelId) {
    const key = `c:${message.channelId}`
    if (!state.inFlightPrefetches.has(key)) {
      state.inFlightPrefetches.add(key)
      void prefetchCommunityLatestMessage(queryClient, message.channelId)
        .catch(() => undefined)
        .finally(() => state.inFlightPrefetches.delete(key))
    }
  }

  if (state.microtaskQueued) return
  if (state.cooldownTimer !== null) {
    state.dirty = true
    return
  }
  const query = queryClient.getQueryCache().find({ queryKey: communityKeys.accountAttention(), exact: true })
  if (query?.state.fetchStatus === "fetching") {
    state.dirty = true
    if (!state.unsubscribe) {
      state.unsubscribe = queryClient.getQueryCache().subscribe((event) => {
        if (event.query.queryHash !== query.queryHash) return
        if (event.query.state.fetchStatus !== "idle") return
        state.unsubscribe?.()
        state.unsubscribe = null
        if (!state.dirty || state.cooldownTimer !== null) return
        state.dirty = false
        dispatchAccountAttentionReconcile(queryClient, state)
      })
    }
    return
  }

  state.microtaskQueued = true
  queueMicrotask(() => {
    state.microtaskQueued = false
    dispatchAccountAttentionReconcile(queryClient, state)
  })
}
