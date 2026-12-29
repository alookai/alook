import type { QueryClient } from "@tanstack/react-query"
import type { CommunityUserCardRead } from "@alook/shared"
import { getCommunityDbRegistry } from "@/lib/community-db/collections"
import {
  isViewerOwnedBotId,
  maskNonOwnedBotProfileCard,
  scrubBotMembersByPredicate,
  scrubSurfaceByPredicate,
} from "@/lib/community/bots/bot-cache-lifecycle"
import { communityKeys, isChannelScopedKey, isProfileCardKey, isServerScopedKey } from "@/lib/query-keys"

function nonOwnedBotPredicate(queryClient: QueryClient, viewerUserId?: string | null): (userId: string) => boolean {
  const registry = getCommunityDbRegistry(queryClient)
  const resolvedViewerId = viewerUserId ?? registry?.accountId ?? null
  return (userId: string) =>
    Boolean(userId) && userId !== resolvedViewerId && !isViewerOwnedBotId(registry, userId, resolvedViewerId)
}

export function scrubReconnectProfileCards(
  queryClient: QueryClient,
  viewerUserId?: string | null,
): void {
  const shouldMask = nonOwnedBotPredicate(queryClient, viewerUserId)
  for (const query of queryClient.getQueryCache().findAll({ queryKey: ["community", "profile"] })) {
    if (!isProfileCardKey(query.queryKey)) continue
    const userId = query.queryKey[2]
    const card = query.state.data as CommunityUserCardRead | undefined
    if (card?.kind !== "bot" || card.ownedByViewer || !shouldMask(userId)) continue
    if (!query.isActive()) queryClient.removeQueries({ queryKey: query.queryKey, exact: true })
    else maskNonOwnedBotProfileCard(queryClient, query)
  }
}

export function scrubReconnectServerBotCaches(
  queryClient: QueryClient,
  serverId: string,
  viewerUserId?: string | null,
): void {
  const shouldMask = nonOwnedBotPredicate(queryClient, viewerUserId)
  for (const query of queryClient.getQueryCache().findAll({ queryKey: communityKeys.members(serverId) })) {
    if (isServerScopedKey(query.queryKey, "members", { serverId, allowExtra: true })) {
      scrubBotMembersByPredicate(queryClient, query.queryKey, true, shouldMask)
    }
  }
  const bansKey = communityKeys.bans(serverId)
  const bansQuery = queryClient.getQueryCache().find({ queryKey: bansKey, exact: true })
  if (bansQuery) {
    const scrubbed = scrubSurfaceByPredicate("bans", bansQuery.state.data, shouldMask)
    if (scrubbed !== null) queryClient.setQueryData(bansKey, scrubbed)
  }
}

export function scrubReconnectChannelRosterBotCaches(
  queryClient: QueryClient,
  targets: {
    memberChannelIds: ReadonlySet<string>
    parentNotifyChannelIds: ReadonlySet<string>
    addableChannelIds: ReadonlySet<string>
    postersChannelIds: ReadonlySet<string>
    permissionsChannelIds: ReadonlySet<string>
  },
  viewerUserId?: string | null,
): void {
  const shouldMask = nonOwnedBotPredicate(queryClient, viewerUserId)
  for (const query of queryClient.getQueryCache().getAll()) {
    const key = query.queryKey
    if (isChannelScopedKey(key, "members", true)) {
      if (targets.memberChannelIds.has(key[2]) || (targets.parentNotifyChannelIds.has(key[2]) && key[4] === "notify")) {
        scrubBotMembersByPredicate(queryClient, key, false, shouldMask)
      }
    } else if (isChannelScopedKey(key, "addable-members", true) && targets.addableChannelIds.has(key[2])) {
      scrubBotMembersByPredicate(queryClient, key, false, shouldMask)
    } else if (isChannelScopedKey(key, "posters") && targets.postersChannelIds.has(key[2])) {
      const scrubbed = scrubSurfaceByPredicate("posters", query.state.data, shouldMask)
      if (scrubbed !== null) queryClient.setQueryData(key, scrubbed)
    } else if (isChannelScopedKey(key, "permissions") && targets.permissionsChannelIds.has(key[2])) {
      const scrubbed = scrubSurfaceByPredicate("permissions", query.state.data, shouldMask)
      if (scrubbed !== null) queryClient.setQueryData(key, scrubbed)
    }
  }
}
