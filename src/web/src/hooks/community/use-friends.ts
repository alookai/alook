"use client"
import { loadAndSeedProfiles } from "@/lib/community/account-cache-lifecycle"
import { CommunityPresenceReadSchema, type CommunityPresenceRead, CommunityAcceptedFriendsReadSchema, CommunityBlockedFriendsReadSchema, CommunityPendingFriendsReadSchema, type CommunityResourceBundle } from "@ameyateams/shared"
import type { z } from "zod"
import { getCommunityDbRegistry } from "@/lib/community-db/collections"
import type { QueryFunctionContext } from "@tanstack/react-query"

import { useQuery, keepPreviousData, type UseQueryResult } from "@tanstack/react-query"
import { useMemo } from "react"
import { apiFetch } from "@/lib/api/client"
import { communityUserProfilePatch } from "@/lib/community/profile-seed"
import { communityKeys } from "@/lib/query-keys"
import type { Friend, PendingRequest, BlockedUser } from "@/lib/community/models/people"
import { useCanonicalIdentitiesByUserId, useCanonicalProfilesByUserId, useFriendshipRows } from "@/lib/community-db/projections"
import { captureCommunityLiveSnapshotToken, assertCommunityLiveSnapshotTokenCurrent, publishCommunityFriendships } from "@/lib/community-db/sync"
import { readCommunityProfile } from "@/lib/community/profile-read"

/**
 * The community read routes wrap their D1 hits in `readOrStale` (see
 * `src/shared/src/db/resilience.ts`). On retry-exhaust they return
 * `200 { …, stale: true }` with empty payloads. Treat that as a query
 * error so `placeholderData: keepPreviousData` keeps the last-good data
 * on screen instead of flipping the UI to a false-empty state.
 */
class StaleReadError extends Error {
  constructor() { super("stale D1 read"); this.name = "StaleReadError" }
}
function throwIfStale<T extends { stale?: boolean }>(v: T): T {
  if (v?.stale) throw new StaleReadError()
  return v
}

/**
 * Fetches the friends / pending-requests / blocked triad in a single query.
 *
 * The context previously fired both endpoints in `Promise.all` from a single
 * `fetchFriends` — consumers always read the three together, so a single query
 * key (`communityKeys.friends()`) is the right cache grain: one invalidation
 * refreshes everything. If we split it, every friend-mutation would need to
 * fire two invalidations.
 */
export type FriendsResponse = {
  friends: Friend[]
  pending: PendingRequest[]
  blocked: BlockedUser[]
}

// Frozen empty fallbacks — see `use-servers.ts` for the rationale.
export const friendsQueryFn = async (context: QueryFunctionContext) => {
  const token = captureCommunityLiveSnapshotToken(context.client), registry = getCommunityDbRegistry(context.client)
  await registry?.ready
  assertCommunityLiveSnapshotTokenCurrent(context.client, token, context.signal)
  await registry!.collections.friendships.preload()
  assertCommunityLiveSnapshotTokenCurrent(context.client, token, context.signal)
  // The legacy aggregate GET /friends ({friends,blocked}) is retired — read each
  // bucket from its own sub-resource endpoint (friends/accepted · friends/blocked
  // · friends/pending) and compose the same triad. Same query key / cache grain
  // as before, so mutations still fire one invalidation.
  const readBucket = <T extends { resources: CommunityResourceBundle; stale?: false } | { stale: true }>(path: string, schema: z.ZodType<T>) => loadAndSeedProfiles(
    origin => apiFetch<unknown>(path, { ...origin, signal: context.signal }).then(data => schema.parse(data)),
    data => {
      if (data.stale) throw new StaleReadError()
      if (data.resources.viewerId !== registry!.accountId) throw new Error("Friend profile account mismatch")
      return data.resources.profiles.map(profile => communityUserProfilePatch(profile.id, profile))
    }, registry, context.signal, token,
  )
  const [acceptedData, blockedData, pendingData] = await Promise.all([
    readBucket("/api/community/friends/accepted", CommunityAcceptedFriendsReadSchema),
    readBucket("/api/community/friends/blocked", CommunityBlockedFriendsReadSchema),
    readBucket("/api/community/friends/pending", CommunityPendingFriendsReadSchema),
  ])
  if (acceptedData.stale || blockedData.stale || pendingData.stale) throw new StaleReadError()
  const rows = [
    ...acceptedData.friends.map(row => ({ ...row, kind: "accepted" as const })),
    ...pendingData.pending,
    ...blockedData.blocked.map(row => ({ ...row, id: `blocked:${row.userId}`, kind: "blocked" as const })),
  ]
  await publishCommunityFriendships(context.client, rows, { token, signal: context.signal })
  return { ids: rows.map(row => row.id) }
}

export function useFriends(options?: { enabled?: boolean; includePresence?: boolean }): UseQueryResult<{ ids: string[] }> & {
  friends: Friend[]
  pending: PendingRequest[]
  blocked: BlockedUser[]
  isDisplayReady: boolean
  isInitialError: boolean
} {
  const query = useQuery({
    queryKey: communityKeys.friends(),
    queryFn: friendsQueryFn,
    enabled: options?.enabled,
    placeholderData: keepPreviousData,
  })
  const includePresence = options?.includePresence ?? true
  const rows = useFriendshipRows()
  const friendUserIds = useMemo(() => rows.map((row) => row.userId), [rows])
  const profilesWithPresence = useCanonicalProfilesByUserId(includePresence ? friendUserIds : [], includePresence && friendUserIds.length > 0)
  const identityProfiles = useCanonicalIdentitiesByUserId(includePresence ? [] : friendUserIds, !includePresence && friendUserIds.length > 0)
  const profilesByUserId = includePresence ? profilesWithPresence : identityProfiles
  const { friends, pending, blocked } = useMemo(() => {
    const friends: Friend[] = [], pending: PendingRequest[] = [], blocked: BlockedUser[] = []
    const rank = new Map(query.data?.ids.map((id, index) => [id, index]))
    for (const row of [...rows].sort((left, right) => (rank.get(left.id) ?? Infinity) - (rank.get(right.id) ?? Infinity))) {
      const profile = readCommunityProfile(profilesByUserId.get(row.userId), row.userId)
      if (row.kind === "accepted") friends.push({ id: row.id, userId: row.userId, name: profile.name, discriminator: profile.discriminator, avatar: profile.avatar, avatarVersion: profile.avatarVersion, status: profile.presence, statusEmoji: profile.statusEmoji, statusText: profile.statusText, sub: row.sub ?? "" })
      else if (row.kind === "blocked") blocked.push({ id: row.id, userId: row.userId, name: profile.name, avatar: profile.avatar, avatarVersion: profile.avatarVersion })
      else pending.push({ id: row.id, userId: row.userId, kind: row.kind, name: profile.name, avatar: profile.avatar, avatarVersion: profile.avatarVersion, needsOwnerApproval: row.needsOwnerApproval })
    }
    return { friends, pending, blocked }
  }, [rows, profilesByUserId, query.data?.ids])
  const isDisplayReady = rows.length > 0 || query.data?.ids.length === 0
  return { ...query, friends, pending, blocked, isDisplayReady, isInitialError: query.isError && !isDisplayReady }
}

/**
 * Fetches the bulk online/offline check for the caller's own friends — the
 * friends-list analogue of `usePresence(serverId)` in `use-server-panels.ts`.
 *
 * Friends can be online without ever sharing a server, so the co-member-
 * scoped WS presence snapshot alone never learns about them. This seeds the
 * global profile map on mount; WS `community:presence.update` events keep it
 * fresh afterward.
 */
export type FriendsPresenceResponse = CommunityPresenceRead

export const friendsPresenceQueryFn = (context: QueryFunctionContext) =>
  loadAndSeedProfiles(
    (origin) => apiFetch<unknown>(
      "/api/community/friends/presence",
      origin,
    ).then(data => throwIfStale(CommunityPresenceReadSchema.parse(data))),
    data => [...data.online.map(id => ({ id, presence: "online" as const })), ...data.offline.map(id => ({ id, presence: "offline" as const }))],
    getCommunityDbRegistry(context.client),
    context.signal,
  )

const EMPTY_ONLINE: readonly string[] = Object.freeze([])

export function useFriendsPresence(enabled = true): UseQueryResult<FriendsPresenceResponse> & {
  online: readonly string[]
} {
  const query = useQuery({
    queryKey: communityKeys.friendsPresence(),
    queryFn: friendsPresenceQueryFn,
    placeholderData: keepPreviousData,
    enabled,
    subscribed: enabled,
  })
  return {
    ...query,
    online: query.data?.online ?? EMPTY_ONLINE,
  }
}
