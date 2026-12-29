import type { QueryClient } from "@tanstack/react-query"
import type { CommunityUserCardRead } from "@alook/shared"
import { getCommunityDbRegistry } from "@/lib/community-db/collections"
import {
  isViewerOwnedBotId,
  maskNonOwnedBotProfileCard,
  scrubBotMembersByPredicate,
  scrubSurfaceByPredicate,
} from "@/lib/community/bots/bot-cache-lifecycle"
import { isChannelScopedKey, isProfileCardKey, isServerScopedKey } from "@/lib/query-keys"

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

export function scrubInactiveReconnectServerBotCaches(
  queryClient: QueryClient,
  viewerUserId?: string | null,
): void {
  const shouldMask = nonOwnedBotPredicate(queryClient, viewerUserId)
  for (const query of queryClient.getQueryCache().getAll()) {
    if (query.isActive()) continue
    const key = query.queryKey
    if (isServerScopedKey(key, "members", { allowExtra: true })) {
      scrubBotMembersByPredicate(queryClient, key, true, shouldMask)
    } else if (isServerScopedKey(key, "bans")) {
      const scrubbed = scrubSurfaceByPredicate("bans", query.state.data, shouldMask)
      if (scrubbed !== null) queryClient.setQueryData(key, scrubbed)
    }
  }
}

export function scrubInactiveReconnectChannelBotCaches(
  queryClient: QueryClient,
  viewerUserId?: string | null,
): void {
  const shouldMask = nonOwnedBotPredicate(queryClient, viewerUserId)
  for (const query of queryClient.getQueryCache().getAll()) {
    if (query.isActive()) continue
    const key = query.queryKey
    if (isChannelScopedKey(key, "members", true) || isChannelScopedKey(key, "addable-members", true)) {
      scrubBotMembersByPredicate(queryClient, key, false, shouldMask)
    } else if (isChannelScopedKey(key, "posters")) {
      const scrubbed = scrubSurfaceByPredicate("posters", query.state.data, shouldMask)
      if (scrubbed !== null) queryClient.setQueryData(key, scrubbed)
    } else if (isChannelScopedKey(key, "permissions")) {
      const scrubbed = scrubSurfaceByPredicate("permissions", query.state.data, shouldMask)
      if (scrubbed !== null) queryClient.setQueryData(key, scrubbed)
    }
  }
}
