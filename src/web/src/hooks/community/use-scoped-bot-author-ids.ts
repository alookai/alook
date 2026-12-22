"use client"

import { useContext, useMemo, useSyncExternalStore } from "react"
import { QueryClientContext, type Query, type QueryClient } from "@tanstack/react-query"
import { useSelector } from "@tanstack/react-store"
import { createServerBotVisibilityStore } from "@/lib/community-db/scoped-bot-visibility"
import { useChannelsByIds, useFriendshipRows, useOptionalCommunityDbRegistry } from "@/lib/community-db/projections"
import { isViewerOwnedBotProfile } from "@/lib/community/social/bot-ownership"
import { communityKeys } from "@/lib/query-keys"

type AuthorIdentityProfile = {
  kind?: "human" | "bot"
  ownerUserId?: string | null
  ownedByViewer?: boolean
}

type ScopedMemberEntry = {
  userId?: string | null
  isBot?: boolean
  kind?: string
}

type ScopedMembersCache = {
  pages?: ReadonlyArray<{ members?: readonly ScopedMemberEntry[]; observed?: boolean }>
  members?: readonly ScopedMemberEntry[]
  observed?: boolean
}

const ABSENT_SERVER_BOT_VISIBILITY = createServerBotVisibilityStore()

function findScopedMemberQueries(
  queryClient: QueryClient,
  serverId: string | null | undefined,
  channelId: string | undefined,
): Query[] {
  const cache = queryClient.getQueryCache()
  return [
    ...(serverId ? cache.findAll({ queryKey: communityKeys.members(serverId) }) : []),
    ...(channelId ? cache.findAll({ queryKey: communityKeys.channelMembers(channelId) }) : []),
  ]
}

function isMatchingScopedMemberQuery(
  queryKey: readonly unknown[],
  serverId: string | null | undefined,
  channelId: string | undefined,
): boolean {
  if (queryKey[0] !== "community" || queryKey[3] !== "members") return false
  return Boolean(
    (serverId && queryKey[1] === "servers" && queryKey[2] === serverId)
    || (channelId && queryKey[1] === "channel" && queryKey[2] === channelId),
  )
}

function collectScopedBotIds(
  queryClient: QueryClient | undefined,
  serverId: string | null | undefined,
  channelId: string | undefined,
): { botIds: Set<string>; maskedIds: Set<string> } {
  const botIds = new Set<string>()
  const maskedIds = new Set<string>()
  if (!queryClient || (serverId === undefined)) return { botIds, maskedIds }
  const record = (members: readonly ScopedMemberEntry[] = [], observed = false) => {
    for (const member of members) {
      if (member.userId && (member.isBot === true || member.kind === "bot")) {
        botIds.add(member.userId)
        maskedIds.delete(member.userId)
      } else if (member.userId && (member.isBot === false || member.kind === "human" || observed)) {
        if (!botIds.has(member.userId)) maskedIds.add(member.userId)
      }
    }
  }
  for (const query of findScopedMemberQueries(queryClient, serverId, channelId)) {
    const data = query.state.data as ScopedMembersCache | undefined
    if (data?.pages) {
      for (const page of data.pages) record(page.members, Boolean(page.observed))
    } else if (data?.members) {
      record(data.members, Boolean(data.observed))
    }
  }
  return { botIds, maskedIds }
}

const getServerSnapshot = () => 0

/**
 * Resolves visible Bot author IDs for message-chain folding without bypassing
 * `Hide My Bots` privacy:
 * - Unloaded / missing channel metadata (`serverId === undefined`): FAIL CLOSED
 *   (viewer-owned bots only; never falls back to warm global profile cache or
 *   server-scoped visibility).
 * - Server channels (`typeof serverId === "string"`): viewer-owned bots +
 *   server/channel scoped member cache + server-scoped bot visibility recorded
 *   from `actor-egress`-projected message/member responses (filtered by masked members).
 * - Non-server channels (`serverId === null`: DM / Group DM / Group DM side thread):
 *   viewer-owned bots + scoped `channelMembers(channelId)` + accepted friends with
 *   `profile.kind === "bot"` (never reads `serverBotVisibility` or non-friend cache).
 */
export function useScopedBotAuthorIds({
  channelId,
  serverId,
  authorProfiles,
  viewerUserId,
  overrideBotAuthorIds,
  enabled = true,
}: {
  channelId?: string
  serverId?: string | null
  authorProfiles: ReadonlyMap<string, AuthorIdentityProfile>
  viewerUserId?: string | null
  overrideBotAuthorIds?: ReadonlySet<string>
  enabled?: boolean
}): ReadonlySet<string> | undefined {
  const queryClient = useContext(QueryClientContext)
  const registry = useOptionalCommunityDbRegistry()
  const needsChannelLookup = Boolean(enabled && !overrideBotAuthorIds && serverId === undefined && channelId)
  const channelLookupIds = useMemo(
    () => (needsChannelLookup && channelId ? [channelId] : []),
    [channelId, needsChannelLookup],
  )
  const channels = useChannelsByIds(channelLookupIds)
  // Distinguish confirmed non-server (`null`) from unloaded/missing (`undefined` -> fail closed).
  const resolvedServerId: string | null | undefined = !enabled
    ? undefined
    : serverId !== undefined
      ? serverId
      : (channelId ? channels.get(channelId)?.serverId : undefined)

  const isServerChannel = typeof resolvedServerId === "string"
  const serverVisibilityStore = enabled && !overrideBotAuthorIds && isServerChannel && registry
    ? registry.runtime.serverBotVisibility
    : ABSENT_SERVER_BOT_VISIBILITY
  const serverScopedBots = useSelector(
    serverVisibilityStore,
    (map) => (isServerChannel ? map.get(resolvedServerId) : undefined),
  )

  // Only subscribe to friendships for confirmed non-server channels (DM / Group DM).
  const friendships = useFriendshipRows(
    undefined,
    Boolean(enabled && !overrideBotAuthorIds && resolvedServerId === null),
  )

  const subscribeActive = Boolean(
    enabled && !overrideBotAuthorIds && queryClient && resolvedServerId !== undefined && (resolvedServerId || channelId),
  )
  const memberCacheRevision = useSyncExternalStore(
    useMemo(() => {
      if (!subscribeActive || !queryClient) return () => () => {}
      return (onStoreChange: () => void) => queryClient.getQueryCache().subscribe((event) => {
        if (!isMatchingScopedMemberQuery(event.query.queryKey, resolvedServerId, channelId)) return
        onStoreChange()
      })
    }, [channelId, queryClient, resolvedServerId, subscribeActive]),
    useMemo(() => {
      if (!subscribeActive || !queryClient) return () => 0
      return () => {
        let stamp = 0
        for (const query of findScopedMemberQueries(queryClient, resolvedServerId, channelId)) {
          stamp += query.state.dataUpdatedAt + query.state.dataUpdateCount
        }
        return stamp
      }
    }, [channelId, queryClient, resolvedServerId, subscribeActive]),
    getServerSnapshot,
  )

  const botIdsKey = useMemo(() => {
    void memberCacheRevision
    if (!enabled || overrideBotAuthorIds) return ""

    const { botIds, maskedIds } = collectScopedBotIds(queryClient, resolvedServerId, channelId)
    if (isServerChannel && serverScopedBots) {
      for (const id of serverScopedBots) {
        if (!maskedIds.has(id)) botIds.add(id)
      }
    }
    if (viewerUserId) {
      for (const [id, profile] of authorProfiles) {
        if (isViewerOwnedBotProfile(profile, viewerUserId)) botIds.add(id)
      }
    }
    if (resolvedServerId === null) {
      for (const row of friendships) {
        if (row.kind === "accepted" && authorProfiles.get(row.userId)?.kind === "bot") {
          botIds.add(row.userId)
        }
      }
    }
    return botIds.size > 0 ? [...botIds].sort().join("\0") : ""
  }, [authorProfiles, channelId, enabled, friendships, isServerChannel, memberCacheRevision, overrideBotAuthorIds, queryClient, resolvedServerId, serverScopedBots, viewerUserId])

  const derivedBotAuthorIds = useMemo<ReadonlySet<string> | undefined>(
    () => (botIdsKey ? new Set(botIdsKey.split("\0")) : undefined),
    [botIdsKey],
  )
  return enabled ? (overrideBotAuthorIds ?? derivedBotAuthorIds) : undefined
}
