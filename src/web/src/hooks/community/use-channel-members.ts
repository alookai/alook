"use client"
import { completeCommunityPublication } from "@/lib/community-db/sync"
import type { ActiveViewGuard } from "@/lib/community/messages/message-send-input"

import { useNativeMutationFacade } from "@/hooks/use-native-mutation-facade"

import { useCallback, useEffect, useMemo, useRef, useState } from "react"
import { createStore, useSelector } from "@tanstack/react-store"
import { useMutation, useMutationState, useQuery, useQueryClient, type Query, type QueryClient, type QueryFunctionContext, type QueryKey, type UseQueryResult } from "@tanstack/react-query"
import { apiFetch } from "@/lib/api/client"
import { communityKeys } from "@/lib/query-keys"
import { MAX_MEMBERS_PAGE_SIZE, parseCommunityServerMembersRead, pickMaskedBotStatus, type CommunityMembersRead, type CommunityRole, type CommunityMemberRelation, type CommunityResourceProfile } from "@alook/shared"
import type { CommunityProfile, CommunityUserCore, Presence } from "@/lib/community/models/people"

import { getCommunityDbRegistry } from "@/lib/community-db/collections"
import { getMemberReadState, useCanonicalProfilesProjection, useServerMemberProjection, useChannelRosterProjection } from "@/lib/community-db/projections"
import { captureCommunityLiveSnapshotToken, assertCommunityLiveSnapshotTokenCurrent, publishCommunityChannelMembersSnapshot, publishCommunityMembersSnapshot, retireCommunityChannelReading, setCanonicalCommunityChannelMember } from "@/lib/community-db/sync"
import { channelMembershipKey, type ChannelMembershipRow } from "@/lib/community-db/schema"
import { communityRequestOptions, seedBotActivityFromPatches } from "@/lib/community/account-cache-lifecycle"
import { beginCommunityProfileSeed, communityUserProfilePatch, patchProfilePreservingGlobalBot, writeCommunityProfilePatches } from "@/lib/community/social/profile-seed"
import { readCommunityProfile } from "@/lib/community/social/profile-read"
import { useCommunityMutationOrigin } from "./community-origin"
import { useCommunityViewSource } from "./use-community-view-source"
import { SEARCH_DEBOUNCE_MS } from "./use-server-members"
import type { ChannelRosterWindow, AddableMembersWindow } from "@/lib/community/directory-window-persistence"

export type ChannelMember = CommunityUserCore & Pick<CommunityMemberRelation, "userId" | "isCreator"> & Pick<CommunityResourceProfile, "statusEmoji" | "statusText"> & {
  id: string
  nickname?: string | null
  sub: string
  role: CommunityRole | null
  status: Presence
  source: NonNullable<ChannelMembershipRow["source"]>
  kind?: "human" | "bot"
  addedBy?: string | null
  addedAt?: string
}

type AddableMember = Pick<ChannelMember, "userId" | "avatar" | "avatarVersion"> & {
  [Field in "name" | "discriminator"]: ChannelMember[Field] | null
} & {
  addRestrictedReason?: "owner_not_in_channel"
}

function isChannelMembersQuery(query: Query) {
  const key = query.queryKey
  return key[0] === "community" && key[1] === "channel" && typeof key[2] === "string" && key[3] === "members"
}

function isChannelAddableMembersQuery(query: Query) {
  const key = query.queryKey
  return key[0] === "community" && key[1] === "channel" && typeof key[2] === "string" && key[3] === "addable-members"
}

function channelWindowBelongsToServer(client: QueryClient, query: Query, serverId: string) {
  const data = query.state.data as { serverId?: string | null } | undefined
  if (data) return data.serverId === serverId
  const channelId = query.queryKey[2]
  if (typeof channelId !== "string") return false
  const registry = getCommunityDbRegistry(client)
  if (registry?.collections.channels.get(channelId)?.serverId === serverId) return true
  return registry?.runtime.ws.get().channelAccessScopes.get(channelId)?.serverId === serverId
}

function cancelAndInvalidateChannelQuery(client: QueryClient, query: Query) {
  const original = captureCommunityLiveSnapshotToken(client)
  void client.cancelQueries({ queryKey: query.queryKey, exact: true }).then(() => {
    assertCommunityLiveSnapshotTokenCurrent(client, original, undefined)
    if (client.getQueryCache().find({ queryKey: query.queryKey, exact: true }) === query) {
      return client.invalidateQueries({ queryKey: query.queryKey, exact: true }, { cancelRefetch: false })
    }
  }).catch(() => undefined)
}

export function findServerChannelMemberQueries(client: QueryClient, serverId: string): Query[] {
  return client.getQueryCache().findAll({ queryKey: [...communityKeys.all, "channel"] }).filter((query) =>
    (isChannelMembersQuery(query) || isChannelAddableMembersQuery(query))
    && channelWindowBelongsToServer(client, query, serverId),
  )
}

export function patchChannelMemberWindowsOnServerLeave(client: QueryClient, serverId: string, userId: string) {
  for (const query of findServerChannelMemberQueries(client, serverId)) {
    if (isChannelMembersQuery(query)) {
      const current = query.state.data as ChannelRosterWindow | undefined
      if (!current) {
        if (query.state.fetchStatus === "fetching") cancelAndInvalidateChannelQuery(client, query)
        continue
      }
      const nextMembers = current.members.filter((member) => member.userId !== userId)
      const nextCreators = current.creatorIds.filter((id) => id !== userId)
      const changed = nextMembers.length !== current.members.length || nextCreators.length !== current.creatorIds.length
      if (changed) {
        client.setQueryData<ChannelRosterWindow>(query.queryKey, {
          ...current,
          members: nextMembers,
          creatorIds: nextCreators,
        })
      }
      if (changed || current.hasMore || query.queryKey[5] === "search") {
        void client.invalidateQueries({ queryKey: query.queryKey, exact: true, refetchType: "active" }, { cancelRefetch: false })
      }
    } else if (isChannelAddableMembersQuery(query)) {
      const current = query.state.data as AddableMembersWindow | undefined
      if (!current) {
        if (query.state.fetchStatus === "fetching") cancelAndInvalidateChannelQuery(client, query)
        continue
      }
      const nextMembers = current.members.filter((member) => member.userId !== userId)
      const changed = nextMembers.length !== current.members.length
      if (changed) {
        client.setQueryData<AddableMembersWindow>(query.queryKey, {
          ...current,
          members: nextMembers,
        })
      }
      if (changed || current.hasMore || query.queryKey[4] === "search") {
        void client.invalidateQueries({ queryKey: query.queryKey, exact: true, refetchType: "active" }, { cancelRefetch: false })
      }
    }
  }
}

export function patchChannelMemberKickWindows(
  client: QueryClient,
  resources: readonly Query[],
  memberId: string,
  userId?: string,
) {
  for (const query of resources) {
    if (client.getQueryCache().find({ queryKey: query.queryKey, exact: true }) !== query) continue
    if (isChannelMembersQuery(query)) {
      const current = query.state.data as ChannelRosterWindow | undefined
      if (!current) continue
      const removedUserIds = new Set<string>(userId ? [userId] : [])
      for (const member of current.members) {
        if (member.id === memberId) removedUserIds.add(member.userId)
      }
      const nextMembers = current.members.filter((member) => member.id !== memberId && !removedUserIds.has(member.userId))
      const nextCreators = current.creatorIds.filter((id) => !removedUserIds.has(id))
      if (nextMembers.length !== current.members.length || nextCreators.length !== current.creatorIds.length) {
        client.setQueryData<ChannelRosterWindow>(query.queryKey, {
          ...current,
          members: nextMembers,
          creatorIds: nextCreators,
        })
      }
    } else if (isChannelAddableMembersQuery(query)) {
      const current = query.state.data as AddableMembersWindow | undefined
      if (!current) continue
      const nextMembers = current.members.filter((member) => member.id !== memberId && (!userId || member.userId !== userId))
      if (nextMembers.length !== current.members.length) {
        client.setQueryData<AddableMembersWindow>(query.queryKey, {
          ...current,
          members: nextMembers,
        })
      }
    }
  }
}

export function invalidateChannelAddableMembersForServer(client: QueryClient, serverId: string) {
  for (const query of findServerChannelMemberQueries(client, serverId)) {
    if (!isChannelAddableMembersQuery(query)) continue
    void client.invalidateQueries({ queryKey: query.queryKey, exact: true }, { cancelRefetch: false })
  }
}

function buildChannelMembersPath(channelId: string, dimension: "access" | "notify", opts?: { cursor?: string; q?: string }) {
  const params = new URLSearchParams({ relation: dimension })
  if (opts?.cursor) params.set("cursor", opts.cursor)
  if (opts?.q) params.set("q", opts.q)
  return "/api/community/channels/" + encodeURIComponent(channelId) + "/members?" + params.toString()
}

async function fetchChannelMembersPage(
  client: QueryClient,
  channelId: string,
  serverId: string | null | undefined,
  relation: "access" | "notify",
  queryKey: QueryKey,
  signal: AbortSignal | undefined,
  opts?: { cursor?: string; q?: string; append?: boolean },
): Promise<ChannelRosterWindow> {
  const token = captureCommunityLiveSnapshotToken(client, channelId), registry = token.registry!
  const resource = client.getQueryCache().find({ queryKey, exact: true })
  const assert = () => {
    assertCommunityLiveSnapshotTokenCurrent(client, token, signal)
    if (resource && client.getQueryCache().find({ queryKey, exact: true }) !== resource) throw new DOMException("Retired channel roster", "AbortError")
  }
  assert()
  await registry.ready
  await Promise.all([registry.collections.channelMemberships.preload(), registry.collections.serverMemberships.preload()])
  const auxiliaryReadEpoch = await registry.captureAuxiliaryReadEpoch()
  assert()
  const channel = registry.collections.channels.get(channelId)
  const scopeId = serverId !== undefined
    ? serverId
    : channel
      ? channel.serverId
      : undefined
  if (scopeId === undefined) throw new DOMException("Missing channel roster scope", "AbortError")
  const overlaySnapshot = registry.runtime.ws.actions.beginPresenceSnapshot()
  const response = await apiFetch<CommunityMembersRead>(
    buildChannelMembersPath(channelId, relation, { cursor: opts?.cursor, q: opts?.q }),
    communityRequestOptions(client, token, signal, assert),
  )
  assert()
  const resources = response
  await publishCommunityChannelMembersSnapshot(
    client,
    scopeId,
    channelId,
    relation,
    resources.members,
    { token, signal },
    resources.profiles,
    opts?.append ? { append: true } : undefined,
  )
  assert()
  const profileByUserId = new Map((resources.profiles ?? []).map((p) => [p.id, p]))
  if (resources.profiles?.length) {
    const visibleBotPatches = resources.profiles
      .filter((profile) => profile.kind === "bot")
      .map((profile) => communityUserProfilePatch(profile.id, profile))
    if (visibleBotPatches.length > 0) {
      seedBotActivityFromPatches(registry, overlaySnapshot, visibleBotPatches)
    }
  }
  const hasMore = Boolean(resources.page?.hasMore && resources.page.nextCursor)
  return {
    serverId: scopeId,
    relation,
    creatorIds: resources.members.filter(member => member.isCreator).map(member => member.userId),
    members: resources.members.map(({ memberId, userId }) => {
      const p = profileByUserId.get(userId)
      return {
        id: memberId ?? userId,
        userId,
        ...(p?.kind === "bot" ? { isBot: true } : {}),
        ...(p?.statusEmoji != null ? { statusEmoji: p.statusEmoji } : {}),
        ...(p?.statusText ? { statusText: p.statusText } : {}),
      }
    }),
    ...(hasMore ? { hasMore: true, cursor: resources.page!.nextCursor! } : {}),
    observed: true,
    ...(auxiliaryReadEpoch ? { auxiliaryReadEpoch } : {}),
  }
}

function channelMembersOptions(client: QueryClient, channelId: string, serverId?: string | null, relation?: "access" | "notify", search = "") {
  const dimension = relation ?? "access"
  const baseKey = communityKeys.channelMembers(channelId, dimension)
  const queryKey: QueryKey = search ? [...baseKey, "search", search] as const : baseKey
  return {
    queryKey,
    queryFn: ({ signal }: { signal: AbortSignal }): Promise<ChannelRosterWindow> =>
      fetchChannelMembersPage(client, channelId, serverId, dimension, queryKey, signal, search ? { q: search, append: true } : undefined),
  }
}

async function fetchAddableMembersPage(
  client: QueryClient,
  serverId: string,
  channelId: string,
  queryKey: QueryKey,
  signal: AbortSignal | undefined,
  opts?: { cursor?: string; q?: string },
): Promise<AddableMembersWindow> {
  const original = captureCommunityLiveSnapshotToken(client, channelId)
  const registry = original.registry!
  const resource = client.getQueryCache().find({ queryKey, exact: true })
  const assert = () => {
    assertCommunityLiveSnapshotTokenCurrent(client, original, signal)
    if (resource && client.getQueryCache().find({ queryKey, exact: true }) !== resource) throw new DOMException("Retired addable members", "AbortError")
  }
  assert()
  await registry.ready
  await Promise.all([registry.collections.serverMemberships.preload(), registry.collections.channelMemberships.preload()])
  const auxiliaryReadEpoch = await registry.captureAuxiliaryReadEpoch()
  assert()
  const profileSnapshot = beginCommunityProfileSeed(registry)
  const overlaySnapshot = registry.runtime.ws.actions.beginPresenceSnapshot()
  const params = new URLSearchParams({ excludeChannelId: channelId, limit: String(MAX_MEMBERS_PAGE_SIZE) })
  if (opts?.cursor) params.set("cursor", opts.cursor)
  if (opts?.q) params.set("q", opts.q)
  const path = "/api/community/servers/" + encodeURIComponent(serverId) + "/members" + (opts?.q ? "/search" : "") + "?" + params.toString()
  const data = parseCommunityServerMembersRead(
    await apiFetch<unknown>(path, communityRequestOptions(client, original, signal, assert)),
    serverId,
    registry.accountId!,
    Boolean(opts?.q),
  )
  assert()
  const patches = data.members.map((member) =>
    patchProfilePreservingGlobalBot(
      registry,
      member.userId,
      {
        ...member,
        kind: member.isBot ? ("bot" as const) : ("human" as const),
      },
      () =>
        communityUserProfilePatch(member.userId, {
          ...member,
          kind: member.isBot ? ("bot" as const) : ("human" as const),
        }),
    ),
  )
  await writeCommunityProfilePatches(patches, registry, { snapshot: profileSnapshot })
  const visibleBotPatches = patches.filter((_, index) => Boolean(data.members[index]?.isBot))
  if (visibleBotPatches.length > 0) seedBotActivityFromPatches(registry, overlaySnapshot, visibleBotPatches)
  await publishCommunityMembersSnapshot(client, serverId, data.members, { token: original, signal })
  assert()
  const hasMore = Boolean(data.hasMore && data.cursor)
  return {
    serverId,
    relation: "access",
    members: data.members.map(({ id, userId, isBot, statusEmoji, statusText, addRestrictedReason }) => ({
      id,
      userId,
      ...(isBot ? { isBot: true } : {}),
      ...(statusEmoji != null ? { statusEmoji } : {}),
      ...(statusText ? { statusText } : {}),
      ...(addRestrictedReason ? { addRestrictedReason } : {}),
    })),
    ...(hasMore ? { hasMore: true, cursor: data.cursor! } : {}),
    observed: true,
    ...(auxiliaryReadEpoch ? { auxiliaryReadEpoch } : {}),
  }
}

function addableMembersQueryFn(serverId: string, channelId: string, queryKey: QueryKey, search = "") {
  return (context: QueryFunctionContext): Promise<AddableMembersWindow> =>
    fetchAddableMembersPage(context.client, serverId, channelId, queryKey, context.signal, search ? { q: search } : undefined)
}

function mergeRosterWindows(current: ChannelRosterWindow, next: ChannelRosterWindow): ChannelRosterWindow {
  const seen = new Set(current.members.map((member) => member.userId))
  const members = [...current.members]
  for (const member of next.members) {
    if (seen.has(member.userId)) continue
    seen.add(member.userId)
    members.push(member)
  }
  const creatorSet = new Set([...current.creatorIds, ...next.creatorIds])
  const { hasMore: _prevHasMore, cursor: _prevCursor, ...rest } = current
  return {
    ...rest,
    members,
    creatorIds: [...creatorSet],
    ...(next.hasMore && next.cursor ? { hasMore: true, cursor: next.cursor } : {}),
    observed: current.observed ?? next.observed,
  }
}

function mergeAddableWindows(current: AddableMembersWindow, next: AddableMembersWindow): AddableMembersWindow {
  const seen = new Set(current.members.map((member) => member.userId))
  const members = [...current.members]
  for (const member of next.members) {
    if (seen.has(member.userId)) continue
    seen.add(member.userId)
    members.push(member)
  }
  const { hasMore: _prevHasMore, cursor: _prevCursor, ...rest } = current
  return {
    ...rest,
    members,
    ...(next.hasMore && next.cursor ? { hasMore: true, cursor: next.cursor } : {}),
    observed: current.observed ?? next.observed,
  }
}

type ChannelMembersResult = Omit<UseQueryResult<ChannelRosterWindow>, "data"> & {
  data: { members: ChannelMember[] } | undefined
  members: ChannelMember[]
  profiles: ReadonlyMap<string, CommunityProfile>
  loading: boolean
  failed: boolean
  observed: boolean
  isCurrentRead: () => boolean
  hasMore: boolean
  loadingMore: boolean
  loadMore: () => void
  isSearching: boolean
  searchQuery: string
  searchMembers: (q: string) => void
}

export function useChannelMembers(channelId: string, enabled = true, serverId?: string | null, relation?: "access" | "notify"): ChannelMembersResult {
  const client = useQueryClient()
  const active = enabled && !!channelId
  const dimension = relation ?? "access"
  const source = useCommunityViewSource(`channel-members-hook:${channelId}:${dimension}`, active)
  const intent = useMemo(() => createStore({ channelId, dimension, query: "", debounced: "" }), [channelId, dimension])
  const searchIntent = useSelector(intent, (state) => state)
  useEffect(() => {
    if (!active || searchIntent.query === searchIntent.debounced) return
    const assert = source.tryCapture()
    if (!assert) return
    const timer = setTimeout(() => {
      try { assert() } catch { return }
      intent.setState((state) => state.query === searchIntent.query ? { ...state, debounced: state.query } : state)
    }, SEARCH_DEBOUNCE_MS)
    return () => clearTimeout(timer)
  }, [active, intent, searchIntent.debounced, searchIntent.query, source])

  const baseOptions = channelMembersOptions(client, channelId, serverId, dimension)
  const query = useQuery({
    ...baseOptions,
    enabled: active,
    subscribed: active,
    staleTime: (cached) => (cached.state.data?.observed !== true ? 0 : Infinity),
  })
  const searching = active && searchIntent.query.length > 0
  const searchReady = searching && searchIntent.query === searchIntent.debounced
  const searchOptions = channelMembersOptions(client, channelId, serverId, dimension, searchIntent.debounced || "__none__")
  const searchQueryResult = useQuery({
    ...searchOptions,
    enabled: searchReady,
    subscribed: searchReady,
    retry: false,
  })
  const activeQuery = searching ? searchQueryResult : query
  const activeQueryKey = searching ? searchOptions.queryKey : baseOptions.queryKey
  const activeWindow = searching ? (searchReady ? searchQueryResult.data : undefined) : query.data

  const resolvedServerId = activeWindow?.serverId === null ? null : activeWindow?.serverId ?? query.data?.serverId ?? serverId ?? null
  const pendingKickMemberIds = useMutationState({
    filters: active
      ? { mutationKey: ["community", "member-command"], status: "pending" }
      : { predicate: () => false },
    select: (mutation) => {
      const variables = mutation.state.variables as { kind?: string; input?: { serverId?: string; memberId?: string } } | undefined
      return variables?.kind === "kick" && resolvedServerId && variables.input?.serverId === resolvedServerId ? variables.input.memberId : undefined
    },
  })
  const pendingKickSet = useMemo(
    () => new Set(pendingKickMemberIds.filter((id): id is string => typeof id === "string")),
    [pendingKickMemberIds],
  )

  const rosterProjection = useChannelRosterProjection(active ? channelId : "", activeWindow?.relation ?? dimension)
  const roster = rosterProjection.data
  const rosterByUserId = useMemo(() => new Map((roster ?? []).map((row) => [row.userId, row])), [roster])
  const effectiveWindowMembers = useMemo(
    () => (activeWindow?.members ?? []).filter((identity) => !pendingKickSet.has(identity.id)),
    [activeWindow?.members, pendingKickSet],
  )
  const windowEntryByUserId = useMemo(
    () => new Map(effectiveWindowMembers.map((entry) => [entry.userId, entry])),
    [effectiveWindowMembers],
  )
  const rosterUserIds = useMemo(
    () => searching ? effectiveWindowMembers.map((member) => member.userId) : (roster?.map((member) => member.userId) ?? []),
    [effectiveWindowMembers, roster, searching],
  )
  const profileProjection = useCanonicalProfilesProjection(rosterUserIds)
  const profiles = profileProjection.data
  const membershipProjection = useServerMemberProjection(resolvedServerId, rosterUserIds)
  const membershipByUserId = useMemo(
    () => new Map((membershipProjection.data ?? []).map((member) => [member.userId, member])),
    [membershipProjection.data],
  )
  const rosterUserIdSet = useMemo(() => new Set((roster ?? []).map((member) => member.userId)), [roster])
  const members = useMemo<ChannelMember[]>(() => {
    const creatorSet = new Set(activeWindow?.creatorIds ?? [])
    const sourceRows = searching
      ? effectiveWindowMembers.flatMap((identity) => {
          const row = rosterByUserId.get(identity.userId)
          return row ? [row] : []
        })
      : (roster ?? [])
    return sourceRows.flatMap((participant) => {
      const member = membershipByUserId.get(participant.userId)
      if (resolvedServerId !== null && !member?.memberId) return []
      if (!profileProjection.resourceProfiles.has(participant.userId)) return []
      const rawProfile = profiles.get(participant.userId)
      const resourceProfile = profileProjection.resourceProfiles.get(participant.userId)
      const profile = readCommunityProfile(rawProfile, participant.userId)
      const windowEntry = windowEntryByUserId.get(participant.userId)
      const isScopedBot = resolvedServerId !== null
        ? windowEntry?.isBot === true
        : (windowEntry?.isBot ?? rawProfile?.kind === "bot")
      const isGloballyKnownHiddenBot = !isScopedBot && rawProfile?.kind === "bot"
      const fallbackMasked =
        isGloballyKnownHiddenBot && windowEntry?.statusEmoji === undefined && windowEntry?.statusText === undefined
          ? pickMaskedBotStatus(participant.userId)
          : null
      const statusEmoji = isScopedBot
        ? (profile.statusEmoji ?? null)
        : isGloballyKnownHiddenBot
          ? (windowEntry?.statusEmoji !== undefined ? windowEntry.statusEmoji : (fallbackMasked?.statusEmoji ?? null))
          : resourceProfile !== undefined
            ? (resourceProfile.statusEmoji ?? null)
            : (windowEntry?.statusEmoji ?? null)
      const statusText = isScopedBot
        ? (profile.statusText ?? "")
        : isGloballyKnownHiddenBot
          ? (windowEntry?.statusText !== undefined ? (windowEntry.statusText ?? "") : (fallbackMasked?.statusText ?? ""))
          : resourceProfile !== undefined
            ? (resourceProfile.statusText ?? "")
            : (windowEntry?.statusText ?? "")
      return [{
        id: member?.memberId ?? participant.userId,
        userId: participant.userId,
        name: member?.nickname ?? profile.name,
        ...(member?.nickname ? { nickname: member.nickname } : {}),
        discriminator: profile.discriminator,
        avatar: profile.avatar,
        avatarVersion: profile.avatarVersion,
        role: member ? member.role as CommunityRole : null,
        sub: "",
        status: profile.presence,
        statusEmoji,
        statusText,
        source: participant.source,
        isCreator: creatorSet.has(participant.userId),
        kind: isScopedBot ? ("bot" as const) : ("human" as const),
        ...(participant.addedBy !== undefined ? { addedBy: participant.addedBy } : {}),
        ...(participant.addedAt !== undefined ? { addedAt: participant.addedAt } : {}),
      }]
    })
  }, [activeWindow?.creatorIds, effectiveWindowMembers, membershipByUserId, profileProjection.resourceProfiles, profiles, resolvedServerId, roster, rosterByUserId, searching, windowEntryByUserId])

  const projections = useMemo(
    () => resolvedServerId === null ? [rosterProjection, profileProjection] : [rosterProjection, membershipProjection, profileProjection],
    [membershipProjection, profileProjection, resolvedServerId, rosterProjection],
  )
  const complete = useMemo(() => (
    !!activeWindow && projections.every(projection => projection.isReady && projection.isEnabled && !projection.isError)
    && effectiveWindowMembers.every(identity => rosterUserIdSet.has(identity.userId)
      && profileProjection.resourceProfiles.has(identity.userId)
      && (resolvedServerId === null || Boolean(membershipByUserId.get(identity.userId)?.memberId)))
    && (searching || (roster ?? []).every(row => profileProjection.resourceProfiles.has(row.userId)
      && (resolvedServerId === null || Boolean(membershipByUserId.get(row.userId)?.memberId))))
  ), [activeWindow, effectiveWindowMembers, membershipByUserId, profileProjection.resourceProfiles, projections, resolvedServerId, roster, rosterUserIdSet, searching])
  const nonViewerUserIds = useMemo(
    () => rosterUserIds.filter((userId) => userId !== rosterProjection.registry?.accountId),
    [rosterProjection.registry?.accountId, rosterUserIds],
  )
  const readState = getMemberReadState(
    active,
    {
      pending: !complete && (!activeWindow || activeQuery.isRefetching),
      failed: !complete && (!searching || searchReady)
        && (activeQuery.isError && !activeQuery.isFetching || !!activeWindow && projections.every(projection => projection.isReady)),
    },
    projections,
    nonViewerUserIds,
    profileProjection.resourceProfiles,
  )
  const data = useMemo(() => active && complete ? { members } : undefined, [active, complete, members])

  const [loadingMoreState, setLoadingMoreState] = useState<{ key: string; active: boolean }>({ key: "", active: false })
  const loadingMoreRef = useRef(false)
  const activeKeyId = `${channelId}:${dimension}:${searching ? searchIntent.debounced : ""}`
  const loadingMore = loadingMoreState.key === activeKeyId && loadingMoreState.active
  const hasMore = Boolean(active && (!searching || searchReady) && activeWindow?.hasMore && activeWindow.cursor)
  const nextCursor = activeWindow?.cursor
  const activeSearchTerm = searching ? searchIntent.debounced : undefined

  const loadMore = useCallback(() => {
    if (!active || !hasMore || !nextCursor || loadingMoreRef.current) return
    const assert = source.tryCapture()
    if (!assert) return
    loadingMoreRef.current = true
    setLoadingMoreState({ key: activeKeyId, active: true })
    const keySnapshot = activeQueryKey
    void fetchChannelMembersPage(
      client,
      channelId,
      serverId,
      dimension,
      keySnapshot,
      assert.signal,
      { cursor: nextCursor, ...(activeSearchTerm ? { q: activeSearchTerm } : {}), append: true },
    ).then((nextPage) => {
      try { assert() } catch { return }
      client.setQueryData<ChannelRosterWindow>(keySnapshot, (current) => current ? mergeRosterWindows(current, nextPage) : nextPage)
    }).catch(() => undefined).finally(() => {
      loadingMoreRef.current = false
      setLoadingMoreState((current) => current.key === activeKeyId ? { key: activeKeyId, active: false } : current)
    })
  }, [active, activeKeyId, activeQueryKey, activeSearchTerm, channelId, client, dimension, hasMore, nextCursor, serverId, source])

  const searchMembers = useCallback((nextQuery: string) => {
    const assert = source.tryCapture()
    if (!assert) return
    intent.setState((state) => {
      const trimmed = nextQuery.trim()
      return state.query === trimmed ? state : { ...state, query: trimmed, debounced: trimmed ? state.debounced : "" }
    })
  }, [intent, source])

  const isCurrentRead = useCallback(() => {
    const state = client.getQueryState<ChannelRosterWindow>(activeQueryKey)
    return active && complete && getCommunityDbRegistry(client) === profileProjection.registry && state?.status === "success"
      && !state.isInvalidated && state.data === activeWindow && state.data?.observed === true
  }, [active, activeQueryKey, activeWindow, client, complete, profileProjection.registry])

  return {
    ...activeQuery,
    data,
    members: active ? members : [],
    profiles,
    ...readState,
    observed: isCurrentRead(),
    isCurrentRead,
    hasMore,
    loadingMore,
    loadMore,
    isSearching: searching,
    searchQuery: searching ? searchIntent.query : "",
    searchMembers,
  }
}

type AddableMembersResult = Omit<UseQueryResult<AddableMembersWindow>, "data"> & {
  data: { members: AddableMember[] } | undefined
  members: AddableMember[]
  observed: boolean
  failed: boolean
  isCurrentRead: () => boolean
  hasMore: boolean
  loadingMore: boolean
  loadMore: () => void
  isSearching: boolean
  searchQuery: string
  searchMembers: (q: string) => void
}

export function useAddableMembers(serverId: string | null | undefined, channelId: string, enabled = true): AddableMembersResult {
  const client = useQueryClient()
  const resolvedServerId = serverId ?? ""
  const active = enabled && !!resolvedServerId && !!channelId
  const source = useCommunityViewSource(`addable-members:${resolvedServerId}:${channelId}`, active)
  const intent = useMemo(() => createStore({ serverId: resolvedServerId, channelId, query: "", debounced: "" }), [resolvedServerId, channelId])
  const searchIntent = useSelector(intent, (state) => state)
  useEffect(() => {
    if (!active || searchIntent.query === searchIntent.debounced) return
    const assert = source.tryCapture()
    if (!assert) return
    const timer = setTimeout(() => {
      try { assert() } catch { return }
      intent.setState((state) => state.query === searchIntent.query ? { ...state, debounced: state.query } : state)
    }, SEARCH_DEBOUNCE_MS)
    return () => clearTimeout(timer)
  }, [active, intent, searchIntent.debounced, searchIntent.query, source])

  const baseKey = communityKeys.channelAddableMembers(channelId)
  const query = useQuery({
    queryKey: baseKey,
    queryFn: addableMembersQueryFn(resolvedServerId, channelId, baseKey),
    enabled: active,
    subscribed: active,
  })
  const searching = active && searchIntent.query.length > 0
  const searchReady = searching && searchIntent.query === searchIntent.debounced
  const searchKey = useMemo(
    () => [...baseKey, "search", searchIntent.debounced || "__none__"] as const,
    [baseKey, searchIntent.debounced],
  )
  const searchQueryResult = useQuery({
    queryKey: searchKey,
    queryFn: addableMembersQueryFn(resolvedServerId, channelId, searchKey, searchIntent.debounced),
    enabled: searchReady,
    subscribed: searchReady,
    retry: false,
  })
  const activeQuery = searching ? searchQueryResult : query
  const activeQueryKey = searching ? searchKey : baseKey
  const activeWindow = searching ? (searchReady ? searchQueryResult.data : undefined) : query.data

  const pendingKickMemberIds = useMutationState({
    filters: active
      ? { mutationKey: ["community", "member-command"], status: "pending" }
      : { predicate: () => false },
    select: (mutation) => {
      const variables = mutation.state.variables as { kind?: string; input?: { serverId?: string; memberId?: string } } | undefined
      return variables?.kind === "kick" && resolvedServerId && variables.input?.serverId === resolvedServerId ? variables.input.memberId : undefined
    },
  })
  const pendingKickSet = useMemo(
    () => new Set(pendingKickMemberIds.filter((id): id is string => typeof id === "string")),
    [pendingKickMemberIds],
  )

  const ids = useMemo(
    () => (activeWindow?.members ?? []).filter((identity) => !pendingKickSet.has(identity.id)),
    [activeWindow?.members, pendingKickSet],
  )
  const idUserIds = useMemo(() => ids.map((member) => member.userId), [ids])
  const profileProjection = useCanonicalProfilesProjection(idUserIds)
  const membershipProjection = useServerMemberProjection(resolvedServerId, idUserIds)
  const rosterProjection = useChannelRosterProjection(channelId, activeWindow?.relation ?? "access")
  const profiles = profileProjection.data
  const memberships = useMemo(() => membershipProjection.data ?? [], [membershipProjection.data])
  const membershipByUserId = useMemo(
    () => new Map(memberships.map((member) => [member.userId, member])),
    [memberships],
  )
  const roster = useMemo(() => rosterProjection.data ?? [], [rosterProjection.data])
  const members = useMemo<AddableMember[]>(() => {
    const present = new Set(roster.map((member) => member.userId))
    return ids.flatMap((identity) => {
      const member = membershipByUserId.get(identity.userId)
      if (present.has(identity.userId) || member?.memberId !== identity.id || !profileProjection.resourceProfiles.has(identity.userId)) return []
      const profile = readCommunityProfile(profiles.get(identity.userId), identity.userId)
      return [{
        userId: identity.userId,
        name: member.nickname ?? profile.name,
        discriminator: profile.discriminator,
        avatar: profile.avatar,
        avatarVersion: profile.avatarVersion,
        ...(identity.addRestrictedReason ? { addRestrictedReason: identity.addRestrictedReason } : {}),
      }]
    })
  }, [ids, profiles, profileProjection.resourceProfiles, membershipByUserId, roster])
  const projections = useMemo(
    () => [profileProjection, membershipProjection, rosterProjection],
    [membershipProjection, profileProjection, rosterProjection],
  )
  const complete = useMemo(() => (
    !!activeWindow && projections.every(projection => projection.isReady && projection.isEnabled && !projection.isError)
    && ids.every(identity => membershipByUserId.get(identity.userId)?.memberId === identity.id && profileProjection.resourceProfiles.has(identity.userId))
  ), [activeWindow, ids, membershipByUserId, profileProjection.resourceProfiles, projections])
  const failed = active && !complete && (!searching || searchReady)
    && (activeQuery.isError && !activeQuery.isFetching || !!activeWindow && projections.every(projection => projection.isReady))
  const data = useMemo(() => active && complete ? { members } : undefined, [active, complete, members])

  const [loadingMoreState, setLoadingMoreState] = useState<{ key: string; active: boolean }>({ key: "", active: false })
  const loadingMoreRef = useRef(false)
  const activeKeyId = `${serverId}:${channelId}:${searching ? searchIntent.debounced : ""}`
  const loadingMore = loadingMoreState.key === activeKeyId && loadingMoreState.active
  const hasMore = Boolean(active && (!searching || searchReady) && activeWindow?.hasMore && activeWindow.cursor)
  const nextCursor = activeWindow?.cursor
  const activeSearchTerm = searching ? searchIntent.debounced : undefined

  const loadMore = useCallback(() => {
    if (!active || !hasMore || !nextCursor || loadingMoreRef.current) return
    const assert = source.tryCapture()
    if (!assert) return
    loadingMoreRef.current = true
    setLoadingMoreState({ key: activeKeyId, active: true })
    const keySnapshot = activeQueryKey
    void fetchAddableMembersPage(
      client,
      resolvedServerId,
      channelId,
      keySnapshot,
      assert.signal,
      { cursor: nextCursor, ...(activeSearchTerm ? { q: activeSearchTerm } : {}) },
    ).then((nextPage) => {
      try { assert() } catch { return }
      client.setQueryData<AddableMembersWindow>(keySnapshot, (current) => current ? mergeAddableWindows(current, nextPage) : nextPage)
    }).catch(() => undefined).finally(() => {
      loadingMoreRef.current = false
      setLoadingMoreState((current) => current.key === activeKeyId ? { key: activeKeyId, active: false } : current)
    })
  }, [active, activeKeyId, activeQueryKey, activeSearchTerm, channelId, client, hasMore, nextCursor, resolvedServerId, source])

  const searchMembers = useCallback((nextQuery: string) => {
    const assert = source.tryCapture()
    if (!assert) return
    intent.setState((state) => {
      const trimmed = nextQuery.trim()
      return state.query === trimmed ? state : { ...state, query: trimmed, debounced: trimmed ? state.debounced : "" }
    })
  }, [intent, source])

  const isCurrentRead = useCallback(() => {
    const state = client.getQueryState<AddableMembersWindow>(activeQueryKey)
    return active && complete && getCommunityDbRegistry(client) === profileProjection.registry && state?.status === "success"
      && !state.isInvalidated && state.data === activeWindow && state.data?.observed === true
  }, [active, activeQueryKey, activeWindow, client, complete, profileProjection.registry])

  return {
    ...activeQuery,
    data,
    members: active && complete ? members : [],
    observed: isCurrentRead(),
    failed,
    isCurrentRead,
    hasMore,
    loadingMore,
    loadMore,
    isSearching: searching,
    searchQuery: searching ? searchIntent.query : "",
    searchMembers,
  }
}

export type ChannelMemberCommandInput = { userId: string; assertActive?: ActiveViewGuard }

export function useChannelMemberCommand(channelId: string, kind: "add" | "remove", options?: { endpoint?: "members" | "participants"; relation?: "access" | "notify"; selfRemoveUserId?: string; onConfirmed?: (userId: string, assertActive: ActiveViewGuard) => void | Promise<void> }) {
  const origin = useCommunityMutationOrigin(), client = useQueryClient()
  const source = useCommunityViewSource(`channel-member-command:${channelId}`)
  type Intent = ChannelMemberCommandInput & { view: ReturnType<typeof source.capture>; original: ReturnType<typeof origin.begin>["token"]; resources: ReturnType<ReturnType<typeof client.getQueryCache>["findAll"]> }
  const isSelfRemove = useCallback((userId: string) => kind === "remove" && Boolean(options?.selfRemoveUserId && userId === options.selfRemoveUserId), [kind, options?.selfRemoveUserId])
  const native = useMutation({
    mutationKey: ["community", "channel-member-command", channelId], scope: { id: "channel-member-command:" + channelId },
    mutationFn: async ({ userId, original, resources, assertActive, view }: Intent) => {
      const selfRetire = isSelfRemove(userId)
      const assert = Object.assign(() => { origin.assert(original); view(); assertActive?.() }, { signal: assertActive?.signal ?? view.signal })
      const assertPostSelf = Object.assign(() => { origin.assertOwner(original); view.assertOwner(); assertActive?.() }, { signal: assertActive?.signal ?? view.signal })
      assert()
      const proof = origin.begin().token, registry = origin.registry!
      await registry.ready
      assert()
      await registry.collections.channelMemberships.preload()
      assert()
      const relation = options?.relation ?? "access"
      const id = channelMembershipKey(channelId, userId, relation)
      const collection = registry.collections.channelMemberships
      let confirmed = false
      const persist = async () => {
        const endpoint = options?.endpoint ?? "members"
        const path = "/api/community/channels/" + encodeURIComponent(channelId) + "/" + endpoint + (kind === "remove" ? "/" + encodeURIComponent(userId) : "")
        if (selfRetire) {
          const ownerController = new AbortController()
          const subscription = registry.runtime.lifecycle.subscribe(() => {
            try { origin.assertOwner(original) } catch { ownerController.abort() }
          })
          const requestSignal = AbortSignal.any([ownerController.signal, assertPostSelf.signal])
          try {
            await apiFetch(path, { method: "DELETE", ...communityRequestOptions(client, original, requestSignal, assertPostSelf) })
            assertPostSelf()
          } finally { subscription.unsubscribe() }
          await completeCommunityPublication(client, () => setCanonicalCommunityChannelMember(client, channelId, userId, relation, false, { event: true }))
          confirmed = true
          return
        }
        await origin.request(original, path, { method: kind === "remove" ? "DELETE" : "POST", signal: assert.signal, assertActive: assert, ...(kind === "add" ? { body: JSON.stringify({ userId }) } : {}) })
        assert()
        confirmed = await completeCommunityPublication(client, () => setCanonicalCommunityChannelMember(client, channelId, userId, relation, kind === "add", { proof: { token: proof } }))
      }
      try {
        const transaction = registry.dbClient.createTransaction({ autoCommit: false, mutationFn: persist })
        const rollbackRetired = () => {
          if (transaction.state !== "completed" && transaction.state !== "failed") transaction.rollback({ error: new DOMException("Retired member command", "AbortError") })
        }
        if (!selfRetire) assert.signal.addEventListener("abort", rollbackRetired, { once: true })
        if (!selfRetire && assert.signal.aborted) rollbackRetired()
        try {
          assert()
          transaction.mutate(() => {
            if (kind === "remove") { if (collection.has(id)) collection.delete(id) }
            else if (!collection.has(id)) collection.insert({ id, channelId, userId, relation, source: "explicit" })
          })
          try {
            if (transaction.mutations.length) await transaction.commit()
            else await persist()
          } catch (error) {
            ;(selfRetire ? assertPostSelf : assert)()
            throw error
          }
          if (confirmed) {
            if (selfRetire) { assertPostSelf(); await options?.onConfirmed?.(userId, assertPostSelf) }
            else { assert(); await options?.onConfirmed?.(userId, assert) }
          }
          if (selfRetire) assertPostSelf()
          else assert()
        } finally {
          if (!selfRetire) assert.signal.removeEventListener("abort", rollbackRetired)
        }
      } finally {
        try {
          if (selfRetire) origin.assertOwner(original)
          else origin.assert(original)
          for (const resource of resources) if (client.getQueryCache().find({ queryKey: resource.queryKey, exact: true }) === resource) void client.invalidateQueries({ queryKey: resource.queryKey, exact: true }).catch(() => undefined)
        } catch {}
      }
    },
  })
  const capture = useCallback((input: string | ChannelMemberCommandInput): Intent => {
    const value = typeof input === "string" ? { userId: input } : input
    value.assertActive?.()
    const view = source.capture()
    view()
    return { ...value, view, original: origin.begin().token, resources: [communityKeys.channelMembers(channelId), communityKeys.channelAddableMembers(channelId)].flatMap((queryKey) => client.getQueryCache().findAll({ queryKey })) }
  }, [origin, client, channelId, source])
  const assertCurrent = useCallback((args: Intent) => { origin.assert(args.original); args.view(); args.assertActive?.() }, [origin])
  const assertSuccess = useCallback((args: Intent) => {
    if (isSelfRemove(args.userId)) { origin.assertOwner(args.original); args.view.assertOwner(); args.assertActive?.(); return }
    assertCurrent(args)
  }, [assertCurrent, isSelfRemove, origin])
  return useNativeMutationFacade(native, capture, assertCurrent, { assertSuccess })
}
export const useAddChannelMember = (channelId: string) => useChannelMemberCommand(channelId, "add")
export function useRemoveChannelMember(channelId: string, serverId?: string, viewerUserId?: string) {
  const client = useQueryClient()
  return useChannelMemberCommand(channelId, "remove", {
    selfRemoveUserId: viewerUserId,
    onConfirmed: async (userId) => {
      if (!viewerUserId || userId !== viewerUserId) return
      const registry = getCommunityDbRegistry(client)
      if (registry) await completeCommunityPublication(client, () => retireCommunityChannelReading(registry, channelId, { reason: "read-denied", serverId: serverId ?? null }))
    },
  })
}
