"use client"

import {
  community_social_friends_search_failed,
} from "#paraglide/messages/community_social_friends_search_failed"
import { useCallback, useEffect, useMemo } from "react"
import { createStore, useSelector } from "@tanstack/react-store"
import { useInfiniteQuery, useMutationState, useQueryClient, replaceEqualDeep, type InfiniteData, type Query, type QueryKey, type QueryClient } from "@tanstack/react-query"
import { measureAnalyticsOperation } from "@/lib/analytics-foundation"
import { webSdk } from "@/lib/alook-sdk"
import { toastApiError } from "@/lib/api/client"
import { getCommunityDbRegistry } from "@/lib/community-db/collections"
import {
  assertCommunityLiveSnapshotTokenCurrent,
  captureCommunityLiveSnapshotToken,
  hadPriorScopePresence,
  publishCommunityMembersSnapshot,
  reconcileDemotedServerBots,
} from "@/lib/community-db/sync"
import { isViewerOwnedBotProfile } from "@/lib/community/social/bot-ownership"
import { communityRequestOptions, seedBotActivityFromPatches } from "@/lib/community/account-cache-lifecycle"
import { shouldRefetchCommunityQueryOnReconnect } from "@/lib/community/navigation/conversation-read"
import { beginCommunityProfileSeed, writeCommunityProfilePatches, communityUserProfilePatch, patchProfilePreservingGlobalBot } from "@/lib/community/social/profile-seed"
import { getMemberReadState, useCanonicalProfilesProjection, useServerMemberProjection } from "@/lib/community-db/projections"
import { resolveScopedMemberBotState } from "@/lib/community/bots/bot-activity-status"
import { readCommunityProfile } from "@/lib/community/social/profile-read"
import { serverMembershipKey } from "@/lib/community-db/schema"
import { useCommunityViewSource } from "./use-community-view-source"
import { communityKeys } from "@/lib/query-keys"
import type { Member } from "@/lib/community/models/people"
import { parseCommunityServerMembersRead } from "@alook/shared"
import type { CommunityMemberJoin, CommunityMemberLeave, CommunityMemberUpdate, CommunityRole } from "@alook/shared"
import type { MemberWindow, MembersWindowCache } from "@/lib/community/directory-window-persistence"
export type { MemberWindow } from "@/lib/community/directory-window-persistence"

type ParsedServerMemberRow = ReturnType<typeof parseCommunityServerMembersRead>["members"][number]

function isMemberRowBot(member: { isBot?: boolean; kind?: "human" | "bot" }): boolean {
  return member.kind === "bot" || member.isBot === true
}

export async function publishProjectedServerMembers(
  client: QueryClient,
  registry: NonNullable<ReturnType<typeof getCommunityDbRegistry>>,
  serverId: string,
  members: readonly ParsedServerMemberRow[],
  options: {
    profileSnapshot: ReturnType<typeof beginCommunityProfileSeed>
    overlaySnapshot: ReturnType<typeof registry.runtime.ws.actions.beginPresenceSnapshot>
    token: ReturnType<typeof captureCommunityLiveSnapshotToken>
    signal: AbortSignal | undefined
  },
) {
  const demotedUserIds = members
    .filter((member) => {
      if (isMemberRowBot(member)) return false
      const existing = registry.collections.profiles.get(member.userId)
      return existing?.kind === "bot"
        && !isViewerOwnedBotProfile(existing, registry.accountId)
        && hadPriorScopePresence(registry, member.userId, serverId)
    })
    .map((member) => member.userId)
  const patches = members.map((member) => {
    const kind = isMemberRowBot(member) ? ("bot" as const) : ("human" as const)
    return patchProfilePreservingGlobalBot(
      registry,
      member.userId,
      { ...member, kind },
      () => communityUserProfilePatch(member.userId, { ...member, kind }),
    )
  })
  await writeCommunityProfilePatches(patches, registry, { snapshot: options.profileSnapshot })
  const visibleBotPatches = patches.filter((_, index) => isMemberRowBot(members[index]!))
  if (visibleBotPatches.length > 0) {
    seedBotActivityFromPatches(registry, options.overlaySnapshot, visibleBotPatches)
  }
  await publishCommunityMembersSnapshot(client, serverId, [...members], {
    token: options.token,
    signal: options.signal,
  })
  reconcileDemotedServerBots(registry, demotedUserIds, serverId)
  return members.map((member) => ({
    id: member.id,
    userId: member.userId,
    ...(isMemberRowBot(member) ? { isBot: true } : {}),
    ...(member.statusEmoji != null ? { statusEmoji: member.statusEmoji } : {}),
    ...(member.statusText ? { statusText: member.statusText } : {}),
    ...(member.addRestrictedReason ? { addRestrictedReason: member.addRestrictedReason } : {}),
  }))
}

export const SEARCH_DEBOUNCE_MS = 200
const EMPTY_MEMBERS: Member[] = []

type MemberReadProtocol = {
  operation: Promise<unknown> | undefined
  token: ReturnType<typeof captureCommunityLiveSnapshotToken>
  profileSnapshot: ReturnType<typeof beginCommunityProfileSeed>
  baselineIds: ReadonlySet<string>
  liveRevision: number
}
const memberReads = new WeakMap<Query, ReturnType<typeof createStore<MemberReadProtocol>>>()

function beginMemberRead(client: QueryClient, key: QueryKey) {
  const resource = client.getQueryCache().find({ queryKey: key, exact: true })
  const existing = resource ? memberReads.get(resource) : undefined
  if (existing && existing.get().operation === resource!.promise) return { resource, protocol: existing.get() }
  const cached = resource?.state.data as MembersWindowCache | undefined
  const protocol: MemberReadProtocol = {
    operation: resource?.promise,
    token: captureCommunityLiveSnapshotToken(client),
    profileSnapshot: beginCommunityProfileSeed(getCommunityDbRegistry(client)),
    baselineIds: new Set(cached?.pages.flatMap((page) => page.members.map((member) => member.id)) ?? []),
    liveRevision: Math.max(0, ...(cached?.pages.map((page) => page.liveRevision ?? 0) ?? [])),
  }
  if (resource) {
    const state = existing ?? createStore(protocol)
    state.setState(() => protocol)
    memberReads.set(resource, state)
  }
  return { resource, protocol }
}

export const membersPageQueryFn = (serverId: string, search = "", limit?: number) =>
  async ({ pageParam, client, signal, queryKey }: { pageParam: string | null | undefined; client: QueryClient; signal?: AbortSignal; queryKey?: QueryKey }): Promise<MemberWindow> => {
    const key = queryKey ?? communityKeys.members(serverId)
    const { resource, protocol } = beginMemberRead(client, key)
    const { token, profileSnapshot } = protocol
    const registry = token.registry!
    const assert = () => {
      assertCommunityLiveSnapshotTokenCurrent(client, token, signal)
      if (resource && client.getQueryCache().find({ queryKey: key, exact: true }) !== resource) throw new DOMException("Retired member resource", "AbortError")
    }
    assert()
    await registry.ready
    await registry.collections.serverMemberships.preload()
    const auxiliaryReadEpoch = await registry.captureAuxiliaryReadEpoch()
    assert()
    const overlaySnapshot = registry.runtime.ws.actions.beginPresenceSnapshot()
    const fetchPage = () => webSdk.servers.listMembers(
      serverId,
      { cursor: pageParam || undefined, q: search || undefined, limit: limit || undefined },
      communityRequestOptions(client, token, signal, assert),
    )
    const raw = search
      ? await measureAnalyticsOperation("search.query", fetchPage, { surface: "members", target: "cold" })
      : await fetchPage()
    const data = parseCommunityServerMembersRead(raw, serverId, registry.accountId!, Boolean(search))
    assert()
    if (data.hasMore && !data.cursor) throw new Error("members page missing cursor")
    const members = await publishProjectedServerMembers(client, registry, serverId, data.members, {
      profileSnapshot,
      overlaySnapshot,
      token,
      signal,
    })
    assert()
    return {
      members,
      hasMore: data.hasMore,
      cursor: data.cursor,
      limit: data.limit,
      ...("total" in data ? { total: data.total } : {}),
      liveRevision: protocol.liveRevision,
      observed: true,
      ...(auxiliaryReadEpoch ? { auxiliaryReadEpoch } : {}),
    }
  }

function mergeMemberWindows(client: QueryClient, key: QueryKey, previous: unknown, next: unknown): MembersWindowCache {
  const incoming = next as MembersWindowCache
  const old = previous as MembersWindowCache | undefined
  const resource = client.getQueryCache().find({ queryKey: key, exact: true })
  const read = resource ? memberReads.get(resource)?.get() : undefined
  if (!read || !old?.pages.length) return replaceEqualDeep(previous, incoming)
  const oldRevision = Math.max(0, ...old.pages.map((page) => page.liveRevision ?? 0))
  if (Math.max(0, ...incoming.pages.map((page) => page.liveRevision ?? 0)) > oldRevision) return replaceEqualDeep(previous, incoming)
  if (oldRevision <= read.liveRevision) return replaceEqualDeep(previous, incoming)
  const serverId = key[2] as string
  const registry = read.token.registry
  const pages = incoming.pages.map((page) => ({ ...page, liveRevision: oldRevision, members: page.members.filter((member) => registry?.collections.serverMemberships.get(serverMembershipKey(serverId, member.userId))?.memberId === member.id), ...(page.total === undefined ? {} : { total: old.pages[0]?.total ?? page.total }) }))
  const tail = pages.at(-1)
  if (tail && !tail.hasMore && key[4] !== "search") {
    const seen = new Set(pages.flatMap((page) => page.members.map((member) => member.id)))
    for (const member of old.pages.flatMap((page) => page.members)) {
      if (read.baselineIds.has(member.id) || seen.has(member.id) || registry?.collections.serverMemberships.get(serverMembershipKey(serverId, member.userId))?.memberId !== member.id) continue
      tail.members.push(member)
      seen.add(member.id)
    }
  }
  return replaceEqualDeep(previous, { ...incoming, pages })
}

export function patchMemberKickWindows(client: QueryClient, resources: readonly Query[], memberId: string) {
  for (const query of resources) {
    if (client.getQueryCache().find({ queryKey: query.queryKey, exact: true }) !== query) continue
    const current = query.state.data as MembersWindowCache | undefined
    if (!current?.pages?.length) continue
    const revision = Math.max(0, ...current.pages.map((page) => page.liveRevision ?? 0)) + 1
    const pages = current.pages.map((page) => ({ ...page, liveRevision: revision, members: page.members.filter((member) => member.id !== memberId), ...(page.total === undefined ? {} : { total: Math.max(0, page.total - 1) }) }))
    client.setQueryData(query.queryKey, { ...current, pages })
  }
}

export function patchMemberWindows(client: QueryClient, event: CommunityMemberJoin | CommunityMemberLeave | CommunityMemberUpdate) {
  const root = communityKeys.members(event.serverId)
  for (const query of client.getQueryCache().findAll({ queryKey: root })) {
    const current = query.state.data as MembersWindowCache | undefined
    if (!current?.pages?.length) {
      if (query.state.fetchStatus !== "fetching") continue
      const original = captureCommunityLiveSnapshotToken(client)
      void client.cancelQueries({ queryKey: query.queryKey, exact: true }).then(() => {
        assertCommunityLiveSnapshotTokenCurrent(client, original, undefined)
        if (client.getQueryCache().find({ queryKey: query.queryKey, exact: true }) === query) return client.invalidateQueries({ queryKey: query.queryKey, exact: true }, { cancelRefetch: false })
      }).catch(() => undefined)
      continue
    }
    if (query.queryKey[4] === "search") {
      if (event.type === "community:member.update" && event.changes.nickname === undefined) continue
      if (event.type !== "community:member.leave") { void client.invalidateQueries({ queryKey: query.queryKey, exact: true }, { cancelRefetch: false }); continue }
    }
    const revision = Math.max(0, ...current.pages.map((page) => page.liveRevision ?? 0)) + 1
    let delta = 0
    let pages = current.pages.map((page) => ({ ...page, liveRevision: revision }))
    if (event.type === "community:member.join") {
      const joinedIdentity = {
        id: event.member.id,
        userId: event.member.userId,
        ...(event.member.kind === "bot" ? { isBot: true } : {}),
      }
      if (pages.some((page) => page.members.some((member) => member.userId === event.member.userId))) {
        if (pages.some((page) => page.members.some((member) => member.id === event.member.id))) continue
        pages = pages.map((page) => ({ ...page, members: page.members.map((member) => member.userId === event.member.userId ? joinedIdentity : member) }))
        client.setQueryData(query.queryKey, { ...current, pages })
        continue
      }
      delta = 1
      const tail = pages.at(-1)!
      if (!tail.hasMore) tail.members = [...tail.members, joinedIdentity]
    } else if (event.type === "community:member.leave") {
      delta = -1
      pages = pages.map((page) => ({ ...page, members: page.members.filter((member) => member.userId !== event.userId) }))
    }
    pages = pages.map((page) => ({ ...page, ...(page.total === undefined ? {} : { total: Math.max(0, page.total + delta) }) }))
    client.setQueryData(query.queryKey, { ...current, pages })
  }
}

type MemberSearchStatus = "idle" | "loading" | "loading-more" | "ready" | "empty" | "error"
export type UseServerMembersBase = {
  members: Member[]
  loading: boolean
  loadingMore: boolean
  hasMore: boolean
  total: number
  failed: boolean
  error?: unknown
  observed: boolean
  refreshing: boolean
  refreshFailed: boolean
  displayReady: boolean
  isCurrentRead: () => boolean
  loadMore: () => void
  refresh: () => void
}
export type UseServerMembers = UseServerMembersBase & {
  isSearching: boolean
  searchQuery: string
  searchStatus: MemberSearchStatus
  reset: () => void
  searchMembers: (q: string) => void
}

function useProjectedServerMemberWindow(
  serverId: string | null,
  data: InfiniteData<MemberWindow, unknown> | undefined,
  enabled: boolean,
  queryState: { isRefetching: boolean; isError: boolean; isFetching: boolean },
) {
  const identities = useMemo(() => {
    const seen = new Set<string>()
    return data?.pages.flatMap((page) => page.members).filter((member) => {
      if (seen.has(member.id)) return false
      seen.add(member.id)
      return true
    }) ?? []
  }, [data])
  const memberUserIds = useMemo(() => identities.map((member) => member.userId), [identities])
  const membershipProjection = useServerMemberProjection(enabled ? serverId : null, memberUserIds)
  const profileProjection = useCanonicalProfilesProjection(enabled ? memberUserIds : [])
  const profiles = profileProjection.data
  const membershipByUserId = useMemo(
    () => new Map((membershipProjection.data ?? []).map((row) => [row.userId, row])),
    [membershipProjection.data],
  )
  const members = useMemo(() => {
    return identities.flatMap((identity) => {
      const row = membershipByUserId.get(identity.userId)
      if (!row || row.memberId !== identity.id || !profileProjection.resourceProfiles.has(identity.userId)) return []
      const rawProfile = profiles.get(identity.userId)
      const resourceProfile = profileProjection.resourceProfiles.get(identity.userId)
      const profile = readCommunityProfile(rawProfile, identity.userId)
      const scoped = resolveScopedMemberBotState({
        userId: identity.userId,
        isScopedBot: identity.isBot === true,
        liveProfile: rawProfile,
        resourceProfile,
        scopedStatus: identity,
      })
      return [{
        id: identity.id,
        userId: identity.userId,
        name: row.nickname ?? profile.name,
        discriminator: profile.discriminator,
        avatar: profile.avatar,
        avatarVersion: profile.avatarVersion,
        role: row.role as CommunityRole,
        status: profile.presence,
        sub: "",
        statusEmoji: scoped.statusEmoji,
        statusText: scoped.statusText ?? "",
        kind: scoped.kind,
      }]
    })
  }, [identities, membershipByUserId, profiles, profileProjection.resourceProfiles])
  const complete = useMemo(() => (
    !!data && membershipProjection.isReady && membershipProjection.isEnabled && !membershipProjection.isError
    && profileProjection.isReady && profileProjection.isEnabled && !profileProjection.isError
    && identities.every(identity => membershipByUserId.get(identity.userId)?.memberId === identity.id
      && profileProjection.resourceProfiles.has(identity.userId))
  ), [data, identities, membershipByUserId, membershipProjection.isEnabled, membershipProjection.isError, membershipProjection.isReady, profileProjection.isEnabled, profileProjection.isError, profileProjection.isReady, profileProjection.resourceProfiles])
  const projectionsReady = membershipProjection.isReady && profileProjection.isReady
  const nonViewerUserIds = useMemo(
    () => memberUserIds.filter((userId) => userId !== membershipProjection.registry?.accountId),
    [memberUserIds, membershipProjection.registry?.accountId],
  )
  const readState = getMemberReadState(
    enabled && !!serverId,
    {
      pending: !complete && (!data || queryState.isRefetching),
      failed: !complete && (queryState.isError && !queryState.isFetching || !!data && projectionsReady),
    },
    [membershipProjection, profileProjection],
    nonViewerUserIds,
    profileProjection.resourceProfiles,
  )
  return { members, complete, readState, profileRegistry: profileProjection.registry }
}

export function useServerMemberBase(serverId: string | null): UseServerMembersBase {
  const queryClient = useQueryClient()
  const source = useCommunityViewSource("server-members-base:" + serverId, !!serverId)
  const key = communityKeys.members(serverId ?? "__none__")
  const infinite = useInfiniteQuery({
    queryKey: key, queryFn: membersPageQueryFn(serverId ?? "__none__"),
    initialPageParam: null as string | null | undefined,
    getNextPageParam: (last) => last.hasMore ? last.cursor : undefined,
    enabled: !!serverId && source.online, subscribed: !!serverId,
    staleTime: query => query.state.data?.pages.some(page => page.observed === false) ? 0 : Infinity, refetchOnReconnect: shouldRefetchCommunityQueryOnReconnect,
    structuralSharing: (previous, next) => mergeMemberWindows(queryClient, key, previous, next),
  })
  const projected = useProjectedServerMemberWindow(serverId, infinite.data, !!serverId, infinite)
  const pendingKicks = useMutationState({ filters: { mutationKey: ["community", "member-command"], status: "pending" }, select: (mutation) => {
    const variables = mutation.state.variables as { kind: string; input: { serverId: string; memberId: string } }
    const current = queryClient.getQueryData<MembersWindowCache>(key)
    return variables.kind === "kick" && variables.input.serverId === serverId && current?.pages.some((page) => page.members.some((member) => member.id === variables.input.memberId)) ? 1 : 0
  } })
  const assertView = useCallback(() => source.capture()(), [source])
  const isCurrentRead = useCallback(() => {
    const state = queryClient.getQueryState<MembersWindowCache>(key)
    return !!serverId && projected.complete && getCommunityDbRegistry(queryClient) === projected.profileRegistry && state?.status === "success"
      && !state.isInvalidated && state.data !== undefined && state.data === infinite.data && state.data.pages.every(page => page.observed === true)
  }, [infinite.data, key, projected.complete, projected.profileRegistry, queryClient, serverId])
  const fetchNextPage = infinite.fetchNextPage
  const hasNextPage = infinite.hasNextPage
  const isFetching = infinite.isFetching
  const loadMore = useCallback(() => {
    assertView()
    if (hasNextPage && !isFetching) void fetchNextPage({ cancelRefetch: false })
  }, [assertView, fetchNextPage, hasNextPage, isFetching])
  const refresh = useCallback(() => {
    assertView()
    void queryClient.invalidateQueries({ queryKey: key }, { cancelRefetch: false })
  }, [assertView, key, queryClient])
  return {
    members: serverId ? projected.members : EMPTY_MEMBERS,
    loading: projected.readState.loading,
    observed: isCurrentRead(),
    isCurrentRead,
    displayReady: projected.complete,
    refreshing: infinite.isFetching,
    refreshFailed: projected.complete && infinite.isError && !infinite.isFetching,
    loadingMore: infinite.isFetchingNextPage,
    hasMore: infinite.hasNextPage,
    total: Math.max(0, (infinite.data?.pages.at(-1)?.total ?? 0) - pendingKicks.reduce<number>((sum, value) => sum + value, 0)),
    failed: projected.readState.failed,
    error: infinite.error,
    loadMore,
    refresh,
  }
}

export function useServerMemberSearch(serverId: string | null, base: UseServerMembersBase): UseServerMembers {
  const queryClient = useQueryClient()
  const source = useCommunityViewSource("server-members-search:" + serverId, !!serverId)
  const intent = useMemo(() => createStore({ queryClient, serverId, query: "", debounced: "" }), [queryClient, serverId])
  const searchIntent = useSelector(intent, (state) => state)
  useEffect(() => {
    if (!serverId || searchIntent.query === searchIntent.debounced) return
    const assert = source.tryCapture()
    if (!assert) return
    const timer = setTimeout(() => {
      try { assert.assertOwner() } catch { return }
      intent.setState((state) => state.query === searchIntent.query ? { ...state, debounced: state.query } : state)
    }, SEARCH_DEBOUNCE_MS)
    return () => clearTimeout(timer)
  }, [intent, searchIntent.query, searchIntent.debounced, serverId, source])
  const key = communityKeys.members(serverId ?? "__none__")
  const searching = !!serverId && !!searchIntent.query
  const searchKey = useMemo(() => [...key, "search", searchIntent.debounced] as const, [key, searchIntent.debounced])
  const searchReady = searching && searchIntent.query === searchIntent.debounced
  const search = useInfiniteQuery({
    queryKey: searchKey, queryFn: membersPageQueryFn(serverId ?? "__none__", searchIntent.debounced),
    initialPageParam: null as string | null | undefined,
    getNextPageParam: (last) => last.hasMore ? last.cursor : undefined,
    enabled: searchReady && source.online, subscribed: searchReady,
    retry: false, staleTime: query => query.state.data?.pages.some(page => page.observed === false) ? 0 : Infinity, refetchOnReconnect: shouldRefetchCommunityQueryOnReconnect,
    structuralSharing: (previous, next) => mergeMemberWindows(queryClient, searchKey, previous, next),
  })
  useEffect(() => {
    if (!searchReady || !search.error || search.isFetching) return
    const assertActive = source.tryCapture()
    if (!assertActive) return
    toastApiError(search.error, community_social_friends_search_failed(), assertActive)
  }, [searchReady, search.error, search.isFetching, source])
  const searchData = searchReady ? search.data : undefined
  const projectedSearch = useProjectedServerMemberWindow(serverId, searchData, searching, search)
  const assertView = useCallback(() => source.capture()(), [source])
  const isSearchCurrentRead = useCallback(() => {
    const state = queryClient.getQueryState<MembersWindowCache>(searchKey)
    return !!serverId && projectedSearch.complete && getCommunityDbRegistry(queryClient) === projectedSearch.profileRegistry && state?.status === "success"
      && !state.isInvalidated && state.data !== undefined && state.data === searchData && state.data.pages.every(page => page.observed === true)
  }, [projectedSearch.complete, projectedSearch.profileRegistry, queryClient, searchData, searchKey, serverId])
  const searchFetchNextPage = search.fetchNextPage
  const searchHasNextPage = search.hasNextPage
  const searchIsFetching = search.isFetching
  const loadMoreSearch = useCallback(() => {
    assertView()
    if (searchReady && searchHasNextPage && !searchIsFetching) void searchFetchNextPage({ cancelRefetch: false })
  }, [assertView, searchFetchNextPage, searchHasNextPage, searchIsFetching, searchReady])
  const reset = useCallback(() => {
    assertView()
    intent.setState((state) => ({ ...state, query: "", debounced: "" }))
  }, [assertView, intent])
  const searchMembers = useCallback((query: string) => {
    try { assertView() } catch { return }
    intent.setState((state) => { const trimmed = query.trim(); return state.query === trimmed ? state : { ...state, query: trimmed, debounced: trimmed ? state.debounced : "" } })
  }, [assertView, intent])

  const searchFailed = searching && searchReady && projectedSearch.readState.failed
  const searchLoading = searching && (!searchReady || projectedSearch.readState.loading)
  if (!searching) {
    return {
      ...base,
      isSearching: false,
      searchQuery: "",
      searchStatus: "idle",
      reset,
      searchMembers,
    }
  }
  return {
    members: projectedSearch.members,
    loading: searchLoading,
    observed: isSearchCurrentRead(),
    isCurrentRead: isSearchCurrentRead,
    displayReady: projectedSearch.complete,
    refreshing: search.isFetching,
    refreshFailed: projectedSearch.complete && search.isError && !search.isFetching,
    loadingMore: search.isFetchingNextPage,
    hasMore: search.hasNextPage,
    total: base.total,
    isSearching: true,
    searchQuery: searchIntent.query,
    searchStatus: !searchReady ? "loading" : search.isFetchingNextPage ? "loading-more" : search.isFetching ? "loading" : searchFailed || search.isError ? "error" : searchLoading ? "loading" : projectedSearch.members.length ? "ready" : "empty",
    failed: searchFailed,
    error: search.error,
    loadMore: loadMoreSearch,
    reset,
    refresh: base.refresh,
    searchMembers,
  }
}

export function useServerMembers(serverId: string | null): UseServerMembers {
  const base = useServerMemberBase(serverId)
  return useServerMemberSearch(serverId, base)
}
