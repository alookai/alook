import { useEffect } from "react"
import { isDesktop, isMobile, type CommunityInboxChanged } from "@alook/shared"
import { CancelledError, queryOptions, useQuery, useQueryClient, type QueryClient } from "@tanstack/react-query"
import { communityRequestOptions } from "@/lib/community/account-cache-lifecycle"
import { webSdk } from "@/lib/alook-sdk"
import { measureAnalyticsOperation } from "@/lib/analytics-foundation"
import { communityKeys } from "@/lib/query-keys"
import { projectReadCoordinatorSnapshot } from "@/hooks/community/read-coordinator-snapshot-projection"
import {
  assertCommunityLiveSnapshotTokenCurrent,
  beginCommunityCommandRevision,
  captureCommunityLiveSnapshotToken,
  publishCommunityLiveSnapshot,
} from "@/lib/community-db/sync"
import { getCommunityDbRegistry } from "@/lib/community-db/collections"
import {
  conversationReadRetryPolicy,
  getOfflineAwareErrorBackoffInterval,
  isConversationAccessError,
  resetOfflineAwareErrorBackoff,
} from "@/lib/community/navigation/conversation-read"
import {
  dismissDesktopSystemNotificationConversation,
  resolveShownDesktopNotificationConversation,
} from "@/lib/community/notifications/desktop-system-notification"
import { dismissMobileSystemNotificationConversation } from "@/lib/community/notifications/mobile-system-notification"
import { dismissWebSystemNotificationConversation } from "@/lib/community/notifications/web-system-notification"
import { isAbortError } from "@/lib/errors"
import { accountAttentionMatchesReadState, reconcileAccountAttention } from "@/hooks/community/use-account-attention"

export type ReadStateEnvelope = Pick<CommunityInboxChanged, "revision" | "inboxChanged">

class ReadStateRevisionPendingError extends Error {}

const disposedClients = new WeakSet<QueryClient>()
const lastDismissedRevisions = new WeakMap<QueryClient, number>()

type DesktopDismissTarget =
  | { kind: "server"; serverId: string; channelId: string }
  | { kind: "dm"; channelId: string }

function snapshotDesktopNotificationTargets(
  registry: NonNullable<ReturnType<typeof getCommunityDbRegistry>>,
): Map<string, DesktopDismissTarget> {
  const targets = new Map<string, DesktopDismissTarget>()
  for (const scope of registry.collections.attentionScopes.values()) {
    targets.set(
      scope.channelId,
      scope.serverId
        ? { kind: "server", serverId: scope.serverId, channelId: scope.channelId }
        : { kind: "dm", channelId: scope.channelId },
    )
  }
  return targets
}

function resolveDesktopNotificationTarget(
  viewerId: string,
  channelId: string,
  registry: ReturnType<typeof getCommunityDbRegistry>,
  previousTargets: ReadonlyMap<string, DesktopDismissTarget> | null,
): DesktopDismissTarget {
  const channel = registry?.collections.channels.get(channelId)
  if (channel) {
    if (
      channel.type === "dm"
      || channel.type === "group_dm"
      || (channel.type === "thread" && !channel.serverId)
    ) {
      return { kind: "dm", channelId }
    }
    if (channel.serverId) {
      return { kind: "server", serverId: channel.serverId, channelId }
    }
  }
  const shown = resolveShownDesktopNotificationConversation(viewerId, channelId)
  if (shown) return shown
  const previous = previousTargets?.get(channelId)
  if (previous) return previous
  return { kind: "dm", channelId }
}

function dismissAdvancedSystemNotifications(
  viewerId: string,
  queryClient: QueryClient,
  previousReadSeq: ReadonlyMap<string, number>,
  nextReadStates: ReadonlyArray<{ channelId: string; lastReadSeq: number }>,
  previousDesktopTargets: ReadonlyMap<string, DesktopDismissTarget> | null,
): void {
  const registry = getCommunityDbRegistry(queryClient)
  if (!registry || registry.accountId !== viewerId) return
  for (const row of nextReadStates) {
    if (row.lastReadSeq <= (previousReadSeq.get(row.channelId) ?? 0)) continue
    if (isDesktop()) {
      const target = resolveDesktopNotificationTarget(
        viewerId,
        row.channelId,
        registry,
        previousDesktopTargets,
      )
      void dismissDesktopSystemNotificationConversation(viewerId, target).catch(() => undefined)
    } else if (isMobile()) {
      void dismissMobileSystemNotificationConversation(viewerId, row.channelId).catch(() => undefined)
    } else {
      void dismissWebSystemNotificationConversation(viewerId, row.channelId).catch(() => undefined)
    }
  }
}

function targetRevision(queryClient: QueryClient) {
  const value = queryClient
    .getQueryCache()
    .find({ queryKey: communityKeys.accountReadStateSnapshot(), exact: true })
    ?.meta?.readStateTargetRevision
  return typeof value === "number" ? value : -1
}

type AccountReadStateOptionsInput = {
  requestedRevision?: number
  dismissAdvanced?: boolean
  minSinceRevision?: number
}

function accountReadStateOptions(
  queryClient: QueryClient,
  opts: AccountReadStateOptionsInput = {},
) {
  const requestedRevision = opts.requestedRevision ?? -1
  const token = getCommunityDbRegistry(queryClient) ? captureCommunityLiveSnapshotToken(queryClient) : null
  const minimumRevision = Math.max(requestedRevision, targetRevision(queryClient))
  return queryOptions({
    queryKey: communityKeys.accountReadStateSnapshot(),
    meta: { readStateTargetRevision: minimumRevision },
    staleTime: 0,
    retry: conversationReadRetryPolicy(
      queryClient.defaultQueryOptions({ queryKey: communityKeys.accountReadStateSnapshot() }).retry,
    ),
    queryFn: async ({ signal }) => {
      if (!token || disposedClients.has(queryClient)) {
        throw new DOMException("Read-state owner retired", "AbortError")
      }
      assertCommunityLiveSnapshotTokenCurrent(queryClient, token, signal)
      const original = queryClient
        .getQueryCache()
        .find({ queryKey: communityKeys.accountReadStateSnapshot(), exact: true })
      const requestToken = beginCommunityCommandRevision(queryClient, token)
      const currentClock = token.registry?.collections.readStateClock.get("account")?.revision
      const sinceRevision = currentClock !== undefined && opts.minSinceRevision !== undefined
        ? Math.min(currentClock, opts.minSinceRevision)
        : currentClock
      const snapshot = await measureAnalyticsOperation(
        "attention.sync",
        () => webSdk.me.getReadState(
          { sinceRevision },
          communityRequestOptions(queryClient, requestToken, signal),
        ),
        { surface: "read_state" },
      )
      assertCommunityLiveSnapshotTokenCurrent(queryClient, token, signal)
      if (!original || queryClient.getQueryCache().get(original.queryHash) !== original) {
        throw new DOMException("Read-state query retired", "AbortError")
      }
      const previousReadSeq = new Map<string, number>()
      for (const row of token.registry!.collections.readStates.values()) {
        previousReadSeq.set(row.channelId, row.lastReadSeq)
      }
      const previousDesktopTargets = isDesktop()
        ? snapshotDesktopNotificationTargets(token.registry!)
        : null
      const shouldDismiss = currentClock !== undefined
        || previousReadSeq.size > 0
        || requestedRevision >= 0
        || opts.dismissAdvanced === true
      const publication = await publishCommunityLiveSnapshot(queryClient, {
        snapshot: { kind: "read-state", data: snapshot },
        proof: {
          kind: "read-state",
          token: requestToken,
          signal,
          requestGeneration: 0,
          currentRequestGeneration: 0,
          targetRevision: Math.max(minimumRevision, targetRevision(queryClient)),
        },
      })
      if (publication === "superseded") {
        throw new ReadStateRevisionPendingError("Read-state snapshot has not reached the requested revision")
      }
      const nextReadStates = [...token.registry!.collections.readStates.values()]
      projectReadCoordinatorSnapshot(queryClient, { readStates: nextReadStates })
      const resolvedRevision = token.registry!.collections.readStateClock.get("account")?.revision ?? snapshot.revision
      if (shouldDismiss && token.viewerId) {
        const mergedReadSeq = new Map<string, number>()
        for (const row of nextReadStates) {
          mergedReadSeq.set(row.channelId, row.lastReadSeq)
        }
        for (const row of snapshot.readStates) {
          const current = mergedReadSeq.get(row.channelId) ?? 0
          if (row.lastReadSeq > current) {
            mergedReadSeq.set(row.channelId, row.lastReadSeq)
          }
        }
        const dismissRows = [...mergedReadSeq.entries()].map(([channelId, lastReadSeq]) => ({
          channelId,
          lastReadSeq,
        }))
        dismissAdvancedSystemNotifications(
          token.viewerId,
          queryClient,
          previousReadSeq,
          dismissRows,
          previousDesktopTargets,
        )
        lastDismissedRevisions.set(
          queryClient,
          Math.max(lastDismissedRevisions.get(queryClient) ?? -1, resolvedRevision),
        )
      }
      return { revision: resolvedRevision }
    },
  })
}

const isPollableReadStateError = (error: unknown) =>
  !isConversationAccessError(error) && !isAbortError(error)

export function useAccountReadState(options?: { enabled?: boolean }) {
  const queryClient = useQueryClient()
  const enabled = options?.enabled ?? true
  useEffect(() => {
    if (!enabled || typeof window === "undefined") return
    const handleOnline = () => {
      const key = communityKeys.accountReadStateSnapshot()
      const cached = queryClient.getQueryCache().find({ queryKey: key, exact: true })
      resetOfflineAwareErrorBackoff(cached)
      if (cached && cached.state.status === "error" && isPollableReadStateError(cached.state.error)) {
        void queryClient.refetchQueries({ queryKey: key, exact: true }, { cancelRefetch: false })
      }
    }
    window.addEventListener("online", handleOnline)
    return () => window.removeEventListener("online", handleOnline)
  }, [enabled, queryClient])
  return useQuery({
    ...accountReadStateOptions(queryClient),
    enabled,
    refetchInterval: (query) => getOfflineAwareErrorBackoffInterval(query, isPollableReadStateError),
    refetchOnWindowFocus: false,
  })
}

export async function reconcileAccountReadState(
  queryClient: QueryClient,
  options: {
    targetRevision?: number
    reconcileAttention?: boolean
    deferAttention?: boolean
    dismissAdvanced?: boolean
    minSinceRevision?: number
  } = {},
) {
  if (disposedClients.has(queryClient)) throw new DOMException("Read-state owner retired", "AbortError")
  const token = captureCommunityLiveSnapshotToken(queryClient)
  const query = queryClient
    .getQueryCache()
    .find({ queryKey: communityKeys.accountReadStateSnapshot(), exact: true })
  resetOfflineAwareErrorBackoff(query)
  if (query && (options.targetRevision ?? -1) > targetRevision(queryClient)) {
    query.setOptions({
      ...query.options,
      meta: { ...query.meta, readStateTargetRevision: options.targetRevision },
    })
  }
  const readOpts: AccountReadStateOptionsInput = {
    requestedRevision: options.targetRevision,
    dismissAdvanced: options.dismissAdvanced,
    minSinceRevision: options.minSinceRevision,
  }
  const read = async () => {
    const retry = (failures: number, error: Error) =>
      error instanceof ReadStateRevisionPendingError && failures < 3
    let result = await queryClient.query({
      ...accountReadStateOptions(queryClient, readOpts),
      retry,
      select: undefined,
    })
    while (result.revision < Math.max(options.targetRevision ?? -1, targetRevision(queryClient))) {
      assertCommunityLiveSnapshotTokenCurrent(queryClient, token, undefined)
      result = await queryClient.query({
        ...accountReadStateOptions(queryClient, readOpts),
        retry,
        select: undefined,
      })
    }
    assertCommunityLiveSnapshotTokenCurrent(queryClient, token, undefined)
    return { revision: result.revision, readStates: [...token.registry!.collections.readStates.values()] }
  }
  const pending = read()
  if (options.reconcileAttention === false) return pending
  const currentClock = token.registry?.collections.readStateClock.get("account")?.revision
  const hasReadClock = currentClock !== undefined
  const expectsRevisionAdvance = (options.targetRevision ?? -1) > (currentClock ?? -1)
  const deferAttention = Boolean(options.deferAttention)
  const initialAttention = hasReadClock && !expectsRevisionAdvance && !deferAttention
    ? reconcileAccountAttention(token.registry!)
    : Promise.resolve(undefined)
  const qualifiedRead = pending.then(
    async snapshot => {
      assertCommunityLiveSnapshotTokenCurrent(queryClient, token, undefined)
      if (!hasReadClock || deferAttention || !accountAttentionMatchesReadState(token.registry!)) {
        await reconcileAccountAttention(token.registry!)
      }
      return snapshot
    },
    async error => {
      if ((!hasReadClock || deferAttention) && token.registry) {
        try {
          assertCommunityLiveSnapshotTokenCurrent(queryClient, token, undefined)
          await reconcileAccountAttention(token.registry)
        } catch {}
      }
      throw error
    },
  )
  const [snapshot, attention] = await Promise.allSettled([qualifiedRead, initialAttention])
  assertCommunityLiveSnapshotTokenCurrent(queryClient, token, undefined)
  if (snapshot.status === "rejected") throw snapshot.reason
  if (attention.status === "rejected" && !(attention.reason instanceof CancelledError)) throw attention.reason
  return snapshot.value
}

export function hasDismissedReadStateRevision(queryClient: QueryClient, revision: number): boolean {
  return (lastDismissedRevisions.get(queryClient) ?? -1) >= revision
}

export function disposeAccountReadStateReconciliation(queryClient: QueryClient) {
  disposedClients.add(queryClient)
  lastDismissedRevisions.delete(queryClient)
  void queryClient.cancelQueries({ queryKey: communityKeys.accountReadStateSnapshot(), exact: true })
}

export function projectReadStateEnvelope(queryClient: QueryClient, envelope: ReadStateEnvelope) {
  const clock = getCommunityDbRegistry(queryClient)?.collections.readStateClock.get("account")
  const query = queryClient.getQueryCache().find({ queryKey: communityKeys.accountReadStateSnapshot(), exact: true })
  return clock && envelope.revision <= clock.revision && query?.state.status !== "error" ? "stale" as const : "gap" as const
}
