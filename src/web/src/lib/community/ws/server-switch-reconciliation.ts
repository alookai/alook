import type { QueryClient } from "@tanstack/react-query"
import { clearLiveBotActivity } from "@/hooks/community/use-channel-following-bots"
import { getCommunityDbRegistry } from "@/lib/community-db/collections"
import { communityKeys } from "@/lib/query-keys"
import { getCommunityRuntime } from "@/stores/community/runtime"

function queryChannelIdBelongsToServer(
  queryClient: QueryClient,
  channelId: string,
  serverId: string,
): boolean {
  const registry = getCommunityDbRegistry(queryClient)
  const row = registry?.collections.channels.get(channelId)
  if (row) return row.serverId === serverId
  const ui = getCommunityRuntime(queryClient).ui.get()
  if (ui.currentServerId !== serverId) return false
  return ui.subscription.channelId === channelId || ui.subscription.secondaryChannelId === channelId
}

export function hasCachedServerStatusQueries(
  queryClient: QueryClient,
  serverId: string,
): boolean {
  if (queryClient.getQueryCache().find({ queryKey: communityKeys.serverFollowingBots(serverId), exact: true })) {
    return true
  }
  if (queryClient.getQueryCache().find({ queryKey: communityKeys.members(serverId), exact: false })) {
    return true
  }
  return queryClient.getQueryCache().getAll().some((query) => {
    const key = query.queryKey
    if (key[0] !== "community" || key[1] !== "channel" || typeof key[2] !== "string") return false
    if (key[3] !== "following-bots" && key[3] !== "members") return false
    return queryChannelIdBelongsToServer(queryClient, key[2], serverId)
  })
}

/**
 * Reconcile server-scoped bot Running/Idle state and canonical profile statuses
 * when returning to a previously unfocused server.
 *
 * `ws-do` sends bot `STATUS_UPDATE` events only to `/room/server-broadcast`
 * active viewers of the focused server, so transitions while unfocused are
 * missed. Invalidating these queries on server switch (never while staying on
 * the same server) immediately refreshes active surfaces and marks inactive
 * cached channels stale without causing request storms.
 */
export function reconcileServerSwitchStatus(
  queryClient: QueryClient,
  serverId: string,
): Promise<void> {
  clearLiveBotActivity(queryClient)
  const tasks: Array<Promise<unknown>> = [
    queryClient.invalidateQueries({
      queryKey: communityKeys.serverFollowingBots(serverId),
      exact: true,
      refetchType: "active",
    }),
    queryClient.invalidateQueries({
      queryKey: communityKeys.members(serverId),
      exact: false,
      refetchType: "active",
    }),
    queryClient.invalidateQueries({
      predicate: (query) => {
        const key = query.queryKey
        if (key[0] !== "community" || key[1] !== "channel" || typeof key[2] !== "string") return false
        if (key[3] !== "following-bots" && key[3] !== "members") return false
        return queryChannelIdBelongsToServer(queryClient, key[2], serverId)
      },
      refetchType: "active",
    }),
  ]
  return Promise.allSettled(tasks).then(() => undefined)
}
