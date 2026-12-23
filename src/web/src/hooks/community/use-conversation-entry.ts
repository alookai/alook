"use client"

import { useCallback, useContext, useEffect, useLayoutEffect, useMemo, useRef, useState, useSyncExternalStore } from "react"
import {
  ConversationResourceContext,
  type ConversationIntent,
  type ConversationResourceResult,
  type SharedConversationResource,
} from "./conversation-resource-context"
import { createStore, useSelector } from "@tanstack/react-store"
import { hashKey, replaceEqualDeep, useIsRestoring, useQuery, useQueryClient, type QueryClient, type QueryKey } from "@tanstack/react-query"
import { useConversationActivity, useConversationPresentation } from "@/contexts/view-activity"
import { CommunityRouteContext } from "@/contexts/community/route-frame"
import { channelHref, normalizeCommunityHref } from "@/lib/community/navigation/community-route"
import { communityMessageProfileIds, type CommunityReadStateResource } from "@alook/shared"
import { useCanonicalMessagesById, useCanonicalProfilesProjection, useChannelReadStateProjection, useChannelRosterRows, useRouteChannelProjection } from "@/lib/community-db/projections"
import { canonicalMessageResource } from "@/lib/community-db/resources"
import { getCommunityDbRegistry } from "@/lib/community-db/collections"
import { useCommunityRuntime } from "@/stores/community/runtime"
import { useMessageOverlayLiveKey } from "@/stores/community/message-stream"
import type { MessageStreamScope } from "@/lib/community/messages/message-stream"
import { isChannelMetadataTokenCurrent } from "@/lib/community/navigation/conversation-qualification"
import {
  assessConversationScope, conversationEntryOptions, currentConversationReadState, deriveLocalConversationNewBoundary, findConversationDisplayWindow, findConversationEntryWindow, getInFlightConversationEntryCutoff, getQualifiedConversationEntry, getQualifiedConversationScope,
  type ConversationEntryResource, type ConversationEntryTarget, type ConversationWindowScope,
} from "@/lib/community/navigation/conversation-entry"
import { messageWindowIdentity, pageCoversNewestTail, type MessageWindowData } from "@/lib/community/messages/message-window"
import { communityKeys } from "@/lib/query-keys"
import { markMessageWindowRetained, reconcileWindow } from "@/lib/community/messages/message-reconcile"
import { isConversationAccessError, isConversationAnchorMissingError } from "@/lib/community/navigation/conversation-read"
import { useCommunityOnlineAccount } from "./community-origin"

type EntryWindow = NonNullable<ReturnType<typeof findConversationEntryWindow>>

function buildConversationResourceScopeKey(target: ConversationEntryTarget | null): string | null {
  if (!target) return null
  return hashKey([
    target.channelId,
    target.serverId ?? null,
    target.anchorMessageId ?? null,
    target.anchorSeq ?? null,
    target.tag ?? null,
    target.preferTail !== false,
    target.newAfterSeq ?? null,
  ])
}

function canReuseSharedResource(
  inherited: SharedConversationResource | null,
  target: ConversationEntryTarget | null,
  intent: ConversationIntent,
  networkEnabled: boolean,
): inherited is SharedConversationResource {
  if (!inherited || !target) return false
  const scopeKey = buildConversationResourceScopeKey(target)
  if (!scopeKey || inherited.scopeKey !== scopeKey) return false
  if (networkEnabled && !inherited.networkEnabled) return false
  if (intent && inherited.intent !== intent) return false
  return true
}

function matchesChannelWindowQuery(
  queryKey: readonly unknown[],
  channelId: string,
  tag: string | null,
  forumFeedHash: string,
  channelsCollectionHash: string | null,
): boolean {
  const identity = messageWindowIdentity(queryKey)
  if (identity) {
    return identity.channelId === channelId && identity.tag === tag && identity.initial.mode !== "since"
  }
  const keyHash = hashKey(queryKey)
  if (keyHash === forumFeedHash) return true
  return channelsCollectionHash !== null && keyHash === channelsCollectionHash
}

function computeWindowCacheSignature(
  client: QueryClient,
  channelId: string,
  tag: string | null,
  forumFeedKey: readonly unknown[],
  includeChannels: boolean,
): string {
  const parts: string[] = []
  for (const query of client.getQueryCache().findAll({ queryKey: communityKeys.channelMessages(channelId) })) {
    const identity = messageWindowIdentity(query.queryKey)
    if (!identity || identity.tag !== tag || identity.initial.mode === "since") continue
    parts.push(`${query.queryHash}:${query.state.dataUpdatedAt}:${query.state.dataUpdateCount}:${query.state.data !== undefined ? 1 : 0}`)
  }
  const forumQuery = client.getQueryCache().find({ queryKey: forumFeedKey, exact: true })
  if (forumQuery) {
    parts.push(`f:${forumQuery.state.dataUpdatedAt}:${forumQuery.state.dataUpdateCount}:${forumQuery.state.data !== undefined ? 1 : 0}`)
  }
  if (includeChannels) {
    const scopeId = getCommunityDbRegistry(client)?.scopeId ?? "anon"
    const channelsQuery = client.getQueryCache().find({
      queryKey: communityKeys.communityDbCollection(scopeId, "channels"),
      exact: true,
    })
    if (channelsQuery) {
      parts.push(`c:${channelsQuery.state.dataUpdatedAt}:${channelsQuery.state.dataUpdateCount}`)
    }
  }
  return parts.join("|")
}

type TailAppendSuppression = {
  ready: boolean
  windowHash: string | null
  windowData: MessageWindowData | undefined
  retainedResourceProfiles: ReadonlyMap<string, unknown> | null
}

function isCanonicalContiguousTailAppend(
  client: QueryClient,
  channelId: string,
  prev: MessageWindowData | undefined,
  next: MessageWindowData | undefined,
  retainedResourceProfiles: ReadonlyMap<string, unknown> | null,
): boolean {
  if (!prev || !next || prev === next || !retainedResourceProfiles) return false
  if (
    !Array.isArray(prev.pages)
    || !Array.isArray(next.pages)
    || !Array.isArray(prev.pageParams)
    || !Array.isArray(next.pageParams)
    || prev.pages.length === 0
    || prev.pages.length !== next.pages.length
    || prev.pageParams.length !== prev.pages.length
    || next.pageParams.length !== next.pages.length
    || prev.pageParams[0]?.mode !== "newest"
    || next.pageParams[0]?.mode !== "newest"
  ) {
    return false
  }
  for (let i = 1; i < prev.pages.length; i += 1) {
    if (prev.pages[i] !== next.pages[i]) return false
  }
  const prevFirst = prev.pages[0]
  const nextFirst = next.pages[0]
  if (
    !prevFirst
    || !nextFirst
    || !Array.isArray(prevFirst.messages)
    || !Array.isArray(nextFirst.messages)
    || prevFirst.hasMoreNewer !== false
    || nextFirst.hasMoreNewer !== false
    || prevFirst.hasMoreOlder !== nextFirst.hasMoreOlder
    || prevFirst.hasMore !== nextFirst.hasMore
    || prevFirst.olderCursor !== nextFirst.olderCursor
    || nextFirst.messages.length <= prevFirst.messages.length
  ) {
    return false
  }
  for (let i = 0; i < prevFirst.messages.length; i += 1) {
    const a = prevFirst.messages[i]
    const b = nextFirst.messages[i]
    if (!a || !b || a.id !== b.id || a.seq !== b.seq) return false
  }
  const registry = getCommunityDbRegistry(client)
  if (!registry || registry.collections.profiles.status !== "ready") return false
  const messages = registry.collections.messages
  const profiles = registry.collections.profiles
  const appendedResources: NonNullable<ReturnType<typeof canonicalMessageResource>>[] = []
  for (let i = prevFirst.messages.length; i < nextFirst.messages.length; i += 1) {
    const ref = nextFirst.messages[i]
    if (!ref || typeof ref.id !== "string" || !ref.id) return false
    const row = messages.get(ref.id)
    if (!row || row.channelId !== channelId || (ref.seq !== undefined && row.seq !== ref.seq)) return false
    const parsed = canonicalMessageResource(registry, row)
    if (!parsed || parsed.approval) return false
    appendedResources.push(parsed)
  }
  for (const profileId of communityMessageProfileIds(appendedResources)) {
    if (!profiles.get(profileId) || !retainedResourceProfiles.has(profileId)) return false
  }
  return true
}

function createChannelWindowCacheTracker(
  client: QueryClient,
  channelId: string,
  tag: string | null,
  forumFeedKey: readonly unknown[],
  forumFeedHash: string,
  channelsCollectionHash: string | null,
  includeChannels: boolean,
  suppressionRef: { current: TailAppendSuppression },
) {
  let version = 0
  let lastSignature = computeWindowCacheSignature(client, channelId, tag, forumFeedKey, includeChannels)
  const subscribe = (notify: () => void) => {
    const currentSignature = computeWindowCacheSignature(client, channelId, tag, forumFeedKey, includeChannels)
    if (currentSignature !== lastSignature) {
      lastSignature = currentSignature
      version += 1
      notify()
    }
    let subscribed = true
    const unsubscribe = client.getQueryCache().subscribe((event) => {
      if (
        event.type !== "added"
        && event.type !== "removed"
        && (event.type !== "updated"
          || event.action.type === "fetch"
          || event.action.type === "pause"
          || event.action.type === "continue")
      ) {
        return
      }
      if (!matchesChannelWindowQuery(event.query.queryKey, channelId, tag, forumFeedHash, channelsCollectionHash)) {
        return
      }
      if (event.type === "added") {
        if (event.query.state.data === undefined) return
        queueMicrotask(() => {
          if (!subscribed) return
          const nextSignature = computeWindowCacheSignature(client, channelId, tag, forumFeedKey, includeChannels)
          if (nextSignature === lastSignature) return
          lastSignature = nextSignature
          version += 1
          notify()
        })
        return
      }
      if (
        event.type === "updated"
        && event.action.type === "success"
        && !includeChannels
        && suppressionRef.current.ready
        && suppressionRef.current.windowHash !== null
        && event.query.queryHash === suppressionRef.current.windowHash
        && isCanonicalContiguousTailAppend(
          client,
          channelId,
          suppressionRef.current.windowData,
          event.query.state.data as MessageWindowData | undefined,
          suppressionRef.current.retainedResourceProfiles,
        )
      ) {
        suppressionRef.current = {
          ...suppressionRef.current,
          windowData: event.query.state.data as MessageWindowData,
        }
        lastSignature = computeWindowCacheSignature(client, channelId, tag, forumFeedKey, includeChannels)
        return
      }
      lastSignature = computeWindowCacheSignature(client, channelId, tag, forumFeedKey, includeChannels)
      version += 1
      notify()
    })
    return () => {
      subscribed = false
      unsubscribe()
    }
  }
  const getSnapshot = () => version
  return { subscribe, getSnapshot }
}

function useChannelWindowCacheVersion(
  client: QueryClient,
  channelId: string,
  tag: string | null,
  includeChannels: boolean,
  suppressionRef: { current: TailAppendSuppression },
): number {
  const forumFeedKey = useMemo(() => communityKeys.forumFeed(channelId, tag), [channelId, tag])
  const forumFeedHash = useMemo(() => hashKey(forumFeedKey), [forumFeedKey])
  const scopeId = getCommunityDbRegistry(client)?.scopeId ?? "anon"
  const channelsCollectionHash = useMemo(
    () => (includeChannels ? hashKey(communityKeys.communityDbCollection(scopeId, "channels")) : null),
    [includeChannels, scopeId],
  )
  const tracker = useMemo(
    () => createChannelWindowCacheTracker(client, channelId, tag, forumFeedKey, forumFeedHash, channelsCollectionHash, includeChannels, suppressionRef),
    [channelsCollectionHash, channelId, client, forumFeedHash, forumFeedKey, includeChannels, suppressionRef, tag],
  )
  return useSyncExternalStore(tracker.subscribe, tracker.getSnapshot, tracker.getSnapshot)
}

function useOwnedConversationResource(target: ConversationEntryTarget | null, intent?: ConversationIntent, consumer: "metadata" | "messages" | "forum" = "metadata", networkEnabled = true): ConversationResourceResult {
  const client = useQueryClient()
  const restoring = useIsRestoring()
  const presented = useConversationPresentation()
  const runtime = useCommunityRuntime()
  const canonical = useRouteChannelProjection(target?.channelId ?? null)
    ?? (target ? getCommunityDbRegistry(client)?.collections.channels.get(target.channelId) : undefined)
  useRouteChannelProjection(canonical?.parentChannelId ?? null)
  useChannelRosterRows(target?.channelId ?? "", "access")
  useChannelRosterRows(canonical?.parentChannelId ?? "", "access")
  const read = useChannelReadStateProjection(target?.channelId ?? null)
  const lifetime = useSelector(runtime.lifecycle, state => state.active ? state.generation : -1)
  const [accountEpoch, accessEpoch, generation, parentGeneration, revoked, serverRevoked] = useSelector(runtime.ws, (state) => [state.profileAccountEpoch, state.accessEpoch,
    target ? state.channelAccessScopes.get(target.channelId)?.generation ?? 0 : 0,
    canonical?.parentChannelId ? state.channelAccessScopes.get(canonical.parentChannelId)?.generation ?? 0 : 0,
    !!target && runtime.ws.actions.isChannelAccessRevoked(target.channelId, target.serverId, canonical?.parentChannelId ?? undefined),
    !!target?.serverId && state.revokedServerIds.has(target.serverId),
  ] as const, { compare: (left, right) => left.every((value, index) => value === right[index]) })
  const channelId = target?.channelId ?? "__none__"
  const serverId = target?.serverId ?? null
  const anchorMessageId = target?.anchorMessageId ?? null
  const anchorSeq = target?.anchorSeq ?? null
  const tag = target?.tag ?? null
  const preferTail = target?.preferTail !== false
  const cutoffScope = hashKey([channelId, serverId, anchorMessageId, anchorSeq, tag, preferTail, accountEpoch, accessEpoch, generation, parentGeneration, lifetime])
  const providedCutoff = target?.newAfterSeq ?? null
  const qualifiedPointer = target && getQualifiedConversationScope(client, target) ? currentConversationReadState(client, channelId) : undefined
  const captureCutoff = () => {
    if (consumer !== "messages") return providedCutoff
    if (providedCutoff !== null) return providedCutoff
    const entryKey = communityKeys.conversationEntry(channelId, {
      serverId, anchorMessageId, anchorSeq, tag, preferTail,
    }, { accountEpoch, accessEpoch, channelGeneration: generation })
    const pendingCutoff = getInFlightConversationEntryCutoff(client, entryKey)
    if (pendingCutoff !== undefined) return pendingCutoff
    return qualifiedPointer?.lastReadSeq ?? null
  }
  const [entryCutoff, setEntryCutoff] = useState(() => ({ client, cutoffScope, intent, providedCutoff, restoring, afterSeq: captureCutoff() }))
  let currentCutoff = entryCutoff
  if (entryCutoff.client !== client || entryCutoff.cutoffScope !== cutoffScope || entryCutoff.intent !== intent || entryCutoff.providedCutoff !== providedCutoff || entryCutoff.restoring !== restoring) {
    currentCutoff = { client, cutoffScope, intent, providedCutoff, restoring, afterSeq: captureCutoff() }
    setEntryCutoff(currentCutoff)
  }
  const onlineAccount = useCommunityOnlineAccount()
  const newAfterSeq = currentCutoff.afterSeq
  const enabled = target !== null && networkEnabled && !restoring && onlineAccount
  const baseInput = useMemo(() => ({ channelId, serverId, anchorMessageId, anchorSeq, tag, preferTail, newAfterSeq }), [channelId, serverId, anchorMessageId, anchorSeq, tag, preferTail, newAfterSeq])
  const qualification = useMemo(() => ({ accountEpoch, accessEpoch, generation, parentGeneration, lifetime, parentId: canonical?.parentChannelId }),
    [accountEpoch, accessEpoch, generation, parentGeneration, lifetime, canonical?.parentChannelId])
  const assessment = assessConversationScope(client, baseInput)
  const scopeAvailable = !!target && !!assessment.scope
  const scope = useMemo(() => ({ qualification, value: scopeAvailable ? getQualifiedConversationScope(client, baseInput) : undefined }),
    [scopeAvailable, client, baseInput, qualification]).value
  const cachedSelection = useMemo(() => {
    const cached = client.getQueryData<ConversationEntryResource>(conversationEntryOptions(client, baseInput).queryKey)
    return { qualification, intent, scope, resource: cached && isChannelMetadataTokenCurrent(cached.proof) ? cached : getQualifiedConversationEntry(client, channelId) }
  }, [client, baseInput, channelId, qualification, intent, scope])
  const cachedResource = cachedSelection.resource
  const input = baseInput
  const request = useMemo(() => ({ qualification, options: conversationEntryOptions(client, input) }), [client, input, qualification])
  const options = request.options
  const entryHash = hashKey(options.queryKey)
  const restoreSubscriptionEnabled = restoring && target !== null
  const subscribeRestoredEntry = useCallback((notify: () => void) => restoreSubscriptionEnabled
    ? client.getQueryCache().subscribe(event => { if (event.query.queryHash === entryHash) notify() }) : () => undefined,
  [client, entryHash, restoreSubscriptionEnabled])
  const readRestoredEntry = useCallback(() => restoreSubscriptionEnabled ? client.getQueryData<ConversationEntryResource>(options.queryKey) : undefined,
    [client, options.queryKey, restoreSubscriptionEnabled])
  const restoredEntry = useSyncExternalStore(subscribeRestoredEntry, readRestoredEntry, readRestoredEntry)
  const parentId = canonical?.parentChannelId ?? undefined
  const [verification, setVerification] = useState(() => ({ runtime, channelId, serverId,
    needed: !serverRevoked && runtime.ws.actions.isChannelAccessRevoked(channelId, serverId, parentId), generation }))
  if (verification.runtime !== runtime || verification.channelId !== channelId || verification.serverId !== serverId) {
    setVerification({ runtime, channelId, serverId,
      needed: !serverRevoked && runtime.ws.actions.isChannelAccessRevoked(channelId, serverId, parentId), generation })
  }
  const query = useQuery({ ...options, enabled: presented && enabled && !revoked, refetchOnReconnect: false, refetchOnWindowFocus: false })
  const anchorMissing = isConversationAnchorMissingError(query.error)
  const fallbackInput = useMemo(() => ({ ...baseInput, anchorMessageId: null, anchorSeq: null }), [baseInput])
  const fallbackRequest = useMemo(() => ({ qualification, options: conversationEntryOptions(client, fallbackInput) }), [client, fallbackInput, qualification])
  const fallbackOptions = fallbackRequest.options
  const fallback = useQuery({ ...fallbackOptions, enabled: presented && enabled && anchorMissing && !revoked, subscribed: !!target && anchorMissing,
    refetchOnReconnect: false, refetchOnWindowFocus: false })
  const resource = query.data && isChannelMetadataTokenCurrent(query.data.proof) ? query.data
    : restoredEntry && isChannelMetadataTokenCurrent(restoredEntry.proof) ? restoredEntry
    : fallback.data && isChannelMetadataTokenCurrent(fallback.data.proof) ? fallback.data
      : cachedResource && isChannelMetadataTokenCurrent(cachedResource.proof) ? cachedResource : undefined
  const readableScope = useMemo(() => scope ?? resource, [scope, resource])
  const qualified = !!target && !!canonical && !!readableScope && !revoked
    && canonical.id === channelId && canonical.serverId === serverId && (!canonical.archived || scopeAvailable)
  const refetch = query.refetch
  useEffect(() => { if (presented && enabled && verification.needed) void refetch({ cancelRefetch: false }) }, [refetch, verification, enabled, presented])
  const queryCutoffMismatch = consumer === "messages"
    && input.newAfterSeq !== null
    && !!query.data
    && query.data.newBoundaryAtEntry.afterSeq !== input.newAfterSeq
  const cutoffSettledRef = useRef<{ entryHash: string; cutoff: typeof currentCutoff } | null>(null)
  useEffect(() => {
    if (consumer !== "messages" || !presented || !enabled || revoked || !query.data || query.isFetching || query.isError) return
    if (!queryCutoffMismatch) {
      cutoffSettledRef.current = { entryHash, cutoff: currentCutoff }
      return
    }
    if (client.getQueryData(options.queryKey) !== query.data) return
    if (cutoffSettledRef.current?.entryHash === entryHash && cutoffSettledRef.current.cutoff === currentCutoff) return
    cutoffSettledRef.current = { entryHash, cutoff: currentCutoff }
    void refetch({ cancelRefetch: false })
  }, [client, consumer, currentCutoff, enabled, entryHash, options.queryKey, presented, query.data, query.isError, query.isFetching, queryCutoffMismatch, refetch, revoked])
  const queryProofCurrent = query.data ? isChannelMetadataTokenCurrent(query.data.proof) : true
  useEffect(() => {
    if (!presented || restoring || !onlineAccount || !target || revoked || !query.data || queryProofCurrent || query.isFetching || query.isError) return
    void client.invalidateQueries({ queryKey: options.queryKey, exact: true })
  }, [client, options.queryKey, query.data, query.isFetching, query.isError, queryProofCurrent, revoked, target, presented, restoring, onlineAccount])
  const fallbackRefetch = fallback.refetch
  const retryVerification = useCallback(() => (anchorMissing ? fallbackRefetch : refetch)({ cancelRefetch: false }), [anchorMissing, fallbackRefetch, refetch])
  useEffect(() => {
    if (!presented || !enabled || !target || !intent || revoked || !query.data || query.isFetching || query.isError) return
    if (client.getQueryData(options.queryKey) !== query.data) return
    const pointer = currentConversationReadState(client, channelId)
    const received = client.getQueryData<MessageWindowData>(query.data.windowKey)
    const anchor = input.anchorMessageId ?? (input.anchorSeq != null ? query.data.selection.anchorMessageId : (input.preferTail !== false ? null : pointer?.lastReadMessageId))
    const receivedHasTarget = anchor
      ? received?.pages?.some(page => Array.isArray(page.messages) && page.messages.some(message => message.id === anchor))
      : pageCoversNewestTail(received?.pages?.[0], received?.pageParams?.[0])
    if (receivedHasTarget) return
    if (pointer && !findConversationEntryWindow(client, input, query.data, pointer)) void client.query({ ...options, select: undefined }).catch(() => undefined)
  }, [client, channelId, enabled, intent, input, options, query.data, query.isFetching, query.isError, revoked, target, presented])
  const currentPointer = read.readState ?? (read.hasSnapshot ? currentConversationReadState(client, channelId) : undefined)
  const isForumFeedSurface = canonical?.type === "forum" && !anchorMessageId && anchorSeq == null
  const tailAppendSuppressionRef = useRef<TailAppendSuppression>({
    ready: false,
    windowHash: null,
    windowData: undefined,
    retainedResourceProfiles: null,
  })
  const windowCacheVersion = useChannelWindowCacheVersion(
    client,
    channelId,
    tag,
    isForumFeedSurface,
    tailAppendSuppressionRef,
  )
  const windowSnapshot = useMemo(() => {
    const retainedIds: string[] = []
    let hasRawMessageWindow = false
    for (const cachedQuery of client.getQueryCache().findAll({ queryKey: communityKeys.channelMessages(channelId) })) {
      const identity = messageWindowIdentity(cachedQuery.queryKey)
      if (!identity || identity.tag !== tag || identity.initial.mode === "since") continue
      if (cachedQuery.state.data !== undefined) hasRawMessageWindow = true
      const value = cachedQuery.state.data as MessageWindowData | undefined
      if (!Array.isArray(value?.pages) || !Array.isArray(value.pageParams) || !value.pages.length || value.pages.length !== value.pageParams.length
        || value.pages.some(page => !Array.isArray(page?.messages) || page.messages.some(message => typeof message?.id !== "string" || !message.id))) continue
      for (const page of value.pages) {
        for (const message of page.messages) retainedIds.push(message.id)
      }
    }
    const forumMessageIds: string[] = []
    const forumProfileIds: string[] = []
    const forum = client.getQueryData<{ pages: import("@/lib/community/channels/forum-feed-window").ForumFeedPage[] }>(communityKeys.forumFeed(channelId, tag))
    if (Array.isArray(forum?.pages)) {
      const channels = getCommunityDbRegistry(client)?.collections.channels
      for (const page of forum.pages) {
        if (!Array.isArray(page?.threads)) continue
        for (const thread of page.threads) {
          if (!thread || typeof thread.id !== "string") continue
          if (Array.isArray(thread.participantIds)) {
            for (const id of thread.participantIds) if (typeof id === "string") forumProfileIds.push(id)
          }
          if (typeof thread.openerMessageId === "string") forumMessageIds.push(thread.openerMessageId)
          const child = channels?.get(thread.id)
          if (child?.firstMessageId) forumMessageIds.push(child.firstMessageId)
        }
      }
    }
    retainedIds.push(...forumMessageIds)
    return {
      retainedIds: [...new Set(retainedIds)],
      forumMessageIds,
      forumProfileIds,
      rawWindowExists: isForumFeedSurface ? forum !== undefined : hasRawMessageWindow,
      version: windowCacheVersion,
    }
  }, [channelId, client, isForumFeedSurface, tag, windowCacheVersion])
  const retainedMessages = useCanonicalMessagesById(windowSnapshot.retainedIds)
  const retainedProfileIds = useMemo(() => {
    const registry = getCommunityDbRegistry(client)
    const retainedResources = [...(retainedMessages?.keys() ?? [])].flatMap(id => {
      const parsed = registry && canonicalMessageResource(registry, registry.collections.messages.get(id))
      return parsed ? [parsed] : []
    })
    return [...new Set([...communityMessageProfileIds(retainedResources), ...windowSnapshot.forumProfileIds])]
  }, [client, retainedMessages, windowSnapshot.forumProfileIds])
  const retainedProfiles = useCanonicalProfilesProjection(retainedProfileIds)
  const windowDependencyToken = useMemo(
    () => ({ version: windowSnapshot.version }),
    // Re-mint whenever matching cache windows, canonical messages/profiles, or channel metadata update.
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [windowSnapshot.version, retainedMessages, retainedProfiles.resourceProfiles, canonical],
  )
  const availableWindow = useMemo(
    () => (readableScope ? findConversationDisplayWindow(client, baseInput, readableScope) : undefined),
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [client, baseInput, readableScope, windowDependencyToken],
  )
  const availableGraph = availableWindow?.resources
  const requiredProfileIds = useMemo(
    () => availableGraph?.profiles.map(profile => profile.id) ?? retainedProfileIds,
    [availableGraph, retainedProfileIds],
  )
  const profilesReady = requiredProfileIds.length === 0 || retainedProfiles.isReady && !retainedProfiles.isError
    && requiredProfileIds.every(id => retainedProfiles.resourceProfiles.has(id))
  const cachedWindow = profilesReady ? availableWindow : undefined
  const dependencyWindowKey = availableWindow?.key ?? resource?.windowKey
  const retainedBodiesReady = useMemo(() => {
    const dependencyWindow = dependencyWindowKey && messageWindowIdentity(dependencyWindowKey)
      ? client.getQueryData<MessageWindowData>(dependencyWindowKey) : undefined
    const dependencyIds = dependencyWindow && Array.isArray(dependencyWindow.pages) && dependencyWindow.pages.every(page => Array.isArray(page?.messages) && page.messages.every(message => typeof message?.id === "string" && message.id))
      ? dependencyWindow.pages.flatMap(page => page.messages.map(message => message.id)) : canonical?.type === "forum" ? windowSnapshot.forumMessageIds : undefined
    const messages = getCommunityDbRegistry(client)?.collections.messages
    return dependencyIds === undefined || dependencyIds.every(id => messages?.get(id)?.channelId === channelId)
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [canonical?.type, channelId, client, dependencyWindowKey, retainedMessages, windowSnapshot.forumMessageIds, windowSnapshot.version])
  const rawWindowExists = windowSnapshot.rawWindowExists
  useEffect(() => {
    if (presented && enabled && qualified && rawWindowExists && retainedProfiles.isReady && !retainedProfiles.isError && retainedBodiesReady && !availableWindow && query.isSuccess && !query.isFetching) {
      void refetch({ cancelRefetch: false })
    }
  }, [presented, enabled, qualified, rawWindowExists, retainedProfiles.isReady, retainedProfiles.isError, retainedBodiesReady, availableWindow, query.isSuccess, query.isFetching, refetch])
  // Local display must not wait for the read snapshot. Keep read-dependent admission separate.
  const displayWindowReady = qualified && cachedWindow !== undefined
  const windowReady = displayWindowReady && currentPointer !== undefined
  useLayoutEffect(() => {
    const windowIdentity = cachedWindow ? messageWindowIdentity(cachedWindow.key) : null
    if (
      !displayWindowReady
      || isForumFeedSurface
      || !cachedWindow
      || windowIdentity?.initial.mode !== "newest"
      || anchorMessageId !== null
      || anchorSeq !== null
      || providedCutoff !== null
      || !retainedProfiles.isReady
      || retainedProfiles.isError
    ) {
      tailAppendSuppressionRef.current = {
        ready: false,
        windowHash: null,
        windowData: undefined,
        retainedResourceProfiles: null,
      }
      return
    }
    const windowData = client.getQueryData<MessageWindowData>(cachedWindow.key)
    let latestSeq = 0
    for (const page of windowData?.pages ?? []) {
      if (typeof page.latestSeq === "number" && page.latestSeq > latestSeq) latestSeq = page.latestSeq
      for (const ref of page.messages) {
        if (typeof ref.seq === "number" && ref.seq > latestSeq) latestSeq = ref.seq
      }
    }
    if (currentPointer && currentPointer.lastReadSeq > latestSeq) {
      tailAppendSuppressionRef.current = {
        ready: false,
        windowHash: null,
        windowData: undefined,
        retainedResourceProfiles: null,
      }
      return
    }
    tailAppendSuppressionRef.current = {
      ready: windowData !== undefined,
      windowHash: hashKey(cachedWindow.key),
      windowData,
      retainedResourceProfiles: retainedProfiles.resourceProfiles,
    }
  }, [anchorMessageId, anchorSeq, cachedWindow, client, currentPointer, displayWindowReady, isForumFeedSurface, providedCutoff, retainedProfiles.isError, retainedProfiles.isReady, retainedProfiles.resourceProfiles, windowCacheVersion])
  const result = useMemo(() => ({
    client, cachedResource, scope: readableScope, currentPointer, displayWindowReady, windowReady, displayWindow: cachedWindow, windowDependencyToken, input, options, query, canonical, resource: qualified ? resource : undefined, canRead: qualified, revoked,
    denied: serverRevoked || revoked && (!verification.needed || generation !== verification.generation) || isConversationAccessError(query.error) && Number((query.error as { status?: unknown } | null)?.status) !== 401, anchorMissing,
    verificationError: (!qualified && anchorMissing ? fallback.error : query.error)?.name === "AbortError" ? null : !qualified && anchorMissing ? fallback.error : query.error,
    verificationPending: !qualified && (anchorMissing ? fallback.isPending : query.isPending),
    verificationFetching: anchorMissing ? fallback.isFetching : query.isFetching,
    verificationFailed: (anchorMissing ? fallback.error : query.error)?.name !== "AbortError" && (anchorMissing ? fallback.errorUpdatedAt : query.errorUpdatedAt) > 0, retryVerification,
  }), [anchorMissing, cachedResource, cachedWindow, canonical, client, currentPointer, displayWindowReady, fallback.error, fallback.errorUpdatedAt, fallback.isFetching, fallback.isPending, generation, input, options, qualified, query, readableScope, resource, retryVerification, revoked, serverRevoked, verification.generation, verification.needed, windowDependencyToken, windowReady])
  return result
}

export function useConversationResource(
  target: ConversationEntryTarget | null,
  intent?: ConversationIntent,
  consumer: "metadata" | "messages" | "forum" = "metadata",
  networkEnabled = true,
): ConversationResourceResult {
  const inherited = useContext(ConversationResourceContext)
  const reuse = canReuseSharedResource(inherited, target, intent, networkEnabled)
  const owned = useOwnedConversationResource(reuse ? null : target, reuse ? null : intent, consumer, reuse ? false : networkEnabled)
  return reuse ? inherited.value : owned
}

export function createSharedConversationResource(
  target: ConversationEntryTarget | null,
  intent: ConversationIntent,
  networkEnabled: boolean,
  value: ConversationResourceResult,
): SharedConversationResource | null {
  const scopeKey = buildConversationResourceScopeKey(target)
  return scopeKey ? { scopeKey, intent, networkEnabled, value } : null
}

export function useSharedConversationResource(
  target: ConversationEntryTarget | null,
  intent?: ConversationIntent,
  consumer: "metadata" | "messages" | "forum" = "metadata",
  networkEnabled = true,
): { value: ConversationResourceResult; shared: SharedConversationResource | null } {
  const value = useConversationResource(target, intent, consumer, networkEnabled)
  const shared = useMemo(
    () => createSharedConversationResource(target, intent, networkEnabled, value),
    [intent, networkEnabled, target, value],
  )
  return useMemo(() => ({ value, shared }), [shared, value])
}

export function useConversationEntry(target: ConversationEntryTarget | null) {
  const context = useContext(CommunityRouteContext)
  const currentIntent = context?.navigation.entryIntent
  const expectedPath = target ? target.serverId === null ? `/c/me/${encodeURIComponent(target.channelId)}` : channelHref(target.serverId, target.channelId) : null
  const workThreadPath = target && target.serverId === null ? `/c/me/threads/${encodeURIComponent(target.channelId)}` : null
  const active = useConversationActivity()
  const presented = useConversationPresentation()
  const onlineAccount = useCommunityOnlineAccount()
  const currentIntentPathname = currentIntent ? normalizeCommunityHref(currentIntent.href).pathname : null
  const incomingIntent = currentIntent && (currentIntentPathname === expectedPath || (workThreadPath !== null && currentIntentPathname === workThreadPath)) ? currentIntent : null
  const [retainedIntent, setRetainedIntent] = useState({ path: expectedPath, intent: incomingIntent })
  const resuming = incomingIntent?.resume === true
  const foreignIntent = currentIntent !== null && incomingIntent === null
  if (retainedIntent.path !== expectedPath || (active && !resuming && !foreignIntent && retainedIntent.intent !== incomingIntent)) {
    setRetainedIntent({ path: expectedPath, intent: incomingIntent })
  }
  const intent = retainedIntent.path !== expectedPath || (active && !resuming && !foreignIntent)
    ? incomingIntent
    : retainedIntent.intent
  const targetChannelId = target?.channelId
  const targetServerId = target?.serverId ?? null
  const targetAnchorMessageId = target?.anchorMessageId
  const targetAnchorSeq = target?.anchorSeq
  const targetTag = target?.tag
  const targetNewAfterSeq = target?.newAfterSeq
  const baseTarget = useMemo<ConversationEntryTarget | null>(() => targetChannelId !== undefined
    ? {
        channelId: targetChannelId,
        serverId: targetServerId,
        anchorMessageId: targetAnchorMessageId,
        anchorSeq: targetAnchorSeq,
        tag: targetTag,
        newAfterSeq: targetNewAfterSeq,
        preferTail: true,
      }
    : null, [targetAnchorMessageId, targetAnchorSeq, targetChannelId, targetNewAfterSeq, targetServerId, targetTag])
  const { client, cachedResource, scope, currentPointer, windowDependencyToken, input, options: entryOptions, query, canonical, resource, canRead, displayWindowReady, windowReady, revoked, denied, anchorMissing } = useConversationResource(baseTarget, intent, "messages")
  const streamScope = useMemo<MessageStreamScope>(() => input.serverId === null
    ? { kind: "dm", id: input.channelId }
    : { kind: "channel", id: input.channelId, serverId: input.serverId }, [input.channelId, input.serverId])
  const overlayLiveKey = useMessageOverlayLiveKey(streamScope)
  const entryIdentity = hashKey([
    input.channelId,
    input.serverId,
    input.anchorMessageId,
    input.anchorSeq,
    input.tag,
    input.preferTail,
    input.newAfterSeq,
    scope?.proof.viewerId ?? null,
    scope?.proof.accountEpoch ?? -1,
  ])
  const resolveEntryNewBoundary = (
    boundaryScope: ConversationWindowScope | undefined,
    boundaryResource: ConversationEntryResource | undefined,
    boundaryWindow: EntryWindow | undefined,
    pointer: (CommunityReadStateResource & { observedRevision?: number }) | undefined,
  ): { boundary: ConversationEntryResource["newBoundaryAtEntry"] | undefined; provisional: boolean } => {
    const serverReady = !!boundaryResource
      && query.isSuccess && !query.isFetching && query.data === boundaryResource
      && (input.newAfterSeq !== null
        ? boundaryResource.newBoundaryAtEntry.afterSeq === input.newAfterSeq
        : boundaryResource.readStateRevision >= (pointer?.observedRevision ?? -1))
    const afterSeq = input.newAfterSeq ?? pointer?.lastReadSeq ?? null
    const local = boundaryScope && boundaryWindow && afterSeq !== null
      ? deriveLocalConversationNewBoundary(client, input, boundaryScope, boundaryWindow.key, afterSeq)
      : undefined
    if (serverReady) {
      if (boundaryResource.newBoundaryAtEntry.target === null
        && local?.boundary.target
        && local.latestSeq > boundaryResource.latestSeqAtEntry) {
        return { boundary: local.boundary, provisional: false }
      }
      return { boundary: boundaryResource.newBoundaryAtEntry, provisional: false }
    }
    if (!query.isError && local?.boundary.target) {
      return { boundary: local.boundary, provisional: input.newAfterSeq === null }
    }
    if (boundaryResource && input.newAfterSeq !== null
      && boundaryResource.newBoundaryAtEntry.target !== null
      && boundaryResource.newBoundaryAtEntry.afterSeq === input.newAfterSeq) {
      return { boundary: boundaryResource.newBoundaryAtEntry, provisional: false }
    }
    return { boundary: undefined, provisional: false }
  }
  const createEntry = () => {
    const pointer = scope ? currentConversationReadState(client, input.channelId) : undefined
    const cachedScope = cachedResource ?? scope
    const covered = cachedScope ? findConversationEntryWindow(client, input, cachedScope, pointer) : undefined
    const window = covered ?? (cachedScope ? findConversationDisplayWindow(client, input, cachedScope) : undefined)
    const resolved = resolveEntryNewBoundary(cachedScope, cachedResource, window, pointer)
    const boundary = resolved.provisional ? undefined : resolved.boundary
    const provisionalNewTarget = resolved.provisional && resolved.boundary?.target
      ? { id: resolved.boundary.target.id, afterSeq: resolved.boundary.afterSeq }
      : null
    return { client, identity: entryIdentity, intent, knownRevision: pointer?.observedRevision ?? -1, state: createStore<{ snapshot: CommunityReadStateResource | null; window: EntryWindow | null; covered: boolean; retained: boolean; newBoundary: ConversationEntryResource["newBoundaryAtEntry"] | undefined; provisionalNewTarget: { id: string; afterSeq: number } | null }>({
      snapshot: pointer ?? null,
      window: window ?? null, covered: !!covered, retained: false, newBoundary: boundary, provisionalNewTarget,
    }) }
  }
  const [entry, setEntry] = useState(createEntry)
  if (entry.client !== client || entry.identity !== entryIdentity || entry.intent !== intent) setEntry(createEntry())
  const selected = useSelector(entry.state, (state) => state)
  const currentRevision = currentPointer?.observedRevision ?? -1
  const candidateResource = resource
  const candidatePointer = candidateResource && candidateResource.readStateRevision >= Math.max(entry.knownRevision, currentRevision)
    ? candidateResource.readStateAtEntry : scope ? currentConversationReadState(client, input.channelId) : undefined
  const candidateScope = candidateResource ?? scope
  const candidate = useMemo(
    () => (!selected.covered && candidateScope
      ? findConversationEntryWindow(client, input, candidateScope, candidatePointer)
      : undefined),
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [candidatePointer, candidateScope, client, input, overlayLiveKey, selected.covered, windowDependencyToken],
  )
  const display = useMemo(
    () => (!selected.window && candidateScope
      ? findConversationDisplayWindow(client, input, candidateScope)
      : undefined),
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [candidateScope, client, input, selected.window, windowDependencyToken],
  )
  const window = canRead ? (selected.retained ? selected.window : candidate) ?? selected.window ?? candidate ?? display ?? null : null
  const snapshot = replaceEqualDeep(selected.snapshot, window ? (!selected.covered ? candidatePointer ?? selected.snapshot : selected.snapshot) ?? null : null)
  const targetCovered = canRead && (selected.covered || !!candidate)
  const resolvedBoundary = selected.newBoundary !== undefined
    ? { boundary: selected.newBoundary, provisional: false }
    : canRead
      ? resolveEntryNewBoundary(candidateScope, candidateResource, window ?? undefined, candidatePointer)
      : { boundary: undefined, provisional: false }
  const newBoundary = resolvedBoundary.boundary
  const frozenBoundary = resolvedBoundary.provisional ? selected.newBoundary : newBoundary
  const provisionalNewTargetId = resolvedBoundary.provisional ? newBoundary?.target?.id ?? null : null
  const provisionalNewTargetAfterSeq = resolvedBoundary.provisional && newBoundary?.target ? newBoundary.afterSeq : null
  const provisionalConfirmed = !resolvedBoundary.provisional && frozenBoundary !== undefined
    && (!selected.provisionalNewTarget || frozenBoundary.target?.id === selected.provisionalNewTarget.id)
  const provisionalNewTarget = useMemo(
    () => provisionalNewTargetId !== null && provisionalNewTargetAfterSeq !== null
      ? { id: provisionalNewTargetId, afterSeq: provisionalNewTargetAfterSeq }
      : provisionalConfirmed
        ? null
        : selected.provisionalNewTarget,
    [provisionalConfirmed, provisionalNewTargetAfterSeq, provisionalNewTargetId, selected.provisionalNewTarget],
  )
  const entryBoundaryPending = input.newAfterSeq === null && selected.newBoundary === undefined && query.isFetching
  useLayoutEffect(() => {
    if (!window || !snapshot || selected.window === window && selected.snapshot === snapshot && selected.covered === targetCovered
      && selected.newBoundary === frozenBoundary
      && selected.provisionalNewTarget?.id === provisionalNewTarget?.id
      && selected.provisionalNewTarget?.afterSeq === provisionalNewTarget?.afterSeq) return
    entry.state.setState(current => ({ ...current, window, snapshot, covered: targetCovered, newBoundary: frozenBoundary, provisionalNewTarget }))
  }, [window, snapshot, targetCovered, frozenBoundary, provisionalNewTarget, entry, selected])
  const retainedMarkerRef = useRef<{ client: QueryClient; key: QueryKey; owner: object } | null>(null)
  const mountedEntryRef = useRef<object | null>(null)
  const releaseRetainedMarker = useCallback(() => {
    const active = retainedMarkerRef.current
    if (!active) return
    retainedMarkerRef.current = null
    markMessageWindowRetained(active.client, active.key, false, active.owner)
  }, [])
  useLayoutEffect(() => {
    mountedEntryRef.current = entry
    return () => {
      if (mountedEntryRef.current === entry) mountedEntryRef.current = null
      releaseRetainedMarker()
    }
  }, [client, entry, releaseRetainedMarker])
  const retainWindow = useCallback(() => {
    if (!canRead || !window || mountedEntryRef.current !== entry) return
    const current = retainedMarkerRef.current
    if (!current || current.client !== client || current.key !== window.key || current.owner !== entry) {
      releaseRetainedMarker()
      retainedMarkerRef.current = { client, key: window.key, owner: entry }
      markMessageWindowRetained(client, window.key, true, entry)
    }
    entry.state.setState(prev => prev.retained ? prev : { ...prev, window, retained: true })
  }, [canRead, client, entry, releaseRetainedMarker, window])
  useEffect(() => {
    if (!presented || !onlineAccount || query.isFetching || !canRead || !selected.covered || !window || !resource || hashKey(window.key) === hashKey(resource.windowKey)) return
    if (client.getQueryData(entryOptions.queryKey) !== resource) return
    const retained = entry.state.get()
    if (!retained.covered || retained.window !== window) return
    const landing = client.getQueryData<MessageWindowData>(resource.windowKey)
    let target = 0
    for (const page of landing?.pages ?? []) {
      const seq = page.latestSeq ?? 0
      if (seq > target) target = seq
    }
    const owner = client.getQueryCache().find({ queryKey: entryOptions.queryKey, exact: true })
    const controller = new AbortController()
    void reconcileWindow(client, {
      kind: input.serverId === null ? "dm" : "channel", scopeId: input.channelId, serverId: input.serverId ?? undefined,
    }, window.key, target, undefined, owner ? { query: owner, signal: controller.signal } : undefined).catch(() => undefined)
    return () => controller.abort()
  }, [canRead, client, entryOptions.queryKey, input.channelId, input.serverId, onlineAccount, resource, window, presented, selected.covered, entry.state, query.isFetching])
  const activeQuery = query
  const refetch = activeQuery.refetch
  const retry = useCallback(() => refetch({ cancelRefetch: false }), [refetch])
  const refreshedBoundary = query.isSuccess && !query.isFetching && query.data && isChannelMetadataTokenCurrent(query.data.proof)
    ? query.data.newBoundaryAtEntry : undefined
  const retiredNewTargetId = refreshedBoundary
    ? (newBoundary?.target && refreshedBoundary.afterSeq === newBoundary.afterSeq && refreshedBoundary.target?.id !== newBoundary.target.id
        ? newBoundary.target.id
        : provisionalNewTarget && refreshedBoundary.afterSeq >= provisionalNewTarget.afterSeq && refreshedBoundary.target?.id !== provisionalNewTarget.id
          ? provisionalNewTarget.id
          : undefined)
    : undefined
  return { ...activeQuery, intent, resource, scope, canonical, canRead, displayWindowReady, windowReady, window, snapshot, newBoundary: canRead ? newBoundary : undefined, retiredNewTargetId, entryBoundaryPending, targetCovered, revoked, denied, anchorMissing,
    initialPositionPending: !targetCovered,
    initialPositionMessageId: null,
    isPending: !!target && !window && !denied && !anchorMissing && !activeQuery.isError && activeQuery.errorUpdatedAt === 0,
    failed: !window && activeQuery.errorUpdatedAt > 0,
    retry, retrying: activeQuery.isFetching, retainWindow, retainedWindow: selected.retained,
  }
}
