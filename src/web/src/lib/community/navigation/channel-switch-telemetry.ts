import type { QueryClient } from "@tanstack/react-query"
import { startAnalyticsTimer } from "@/lib/analytics-foundation"
import type { CommunityDbRegistry } from "@/lib/community-db/collections"
import { communityKeys } from "@/lib/query-keys"

export type ChannelSwitchTarget = "warm" | "cold"
export type ChannelSwitchSurface = "channel" | "dm" | "forum" | "server" | "desktop_tab"

function hasSettledQueryData(queryClient: QueryClient, queryKey: readonly unknown[]): boolean {
  return queryClient
    .getQueryCache()
    .findAll({ queryKey })
    .some((query) => query.state.status === "success" && query.state.data !== undefined)
}

export function resolveChannelSwitchTarget(
  queryClient: QueryClient | null | undefined,
  channelId: string,
  kind?: "channel" | "dm" | "forum",
): ChannelSwitchTarget {
  if (!queryClient || !channelId) return "cold"
  if (kind === "forum") {
    return hasSettledQueryData(queryClient, communityKeys.forumFeeds(channelId)) ? "warm" : "cold"
  }
  if (hasSettledQueryData(queryClient, communityKeys.channelMessages(channelId))) {
    return "warm"
  }
  if (kind === undefined && hasSettledQueryData(queryClient, communityKeys.forumFeeds(channelId))) {
    return "warm"
  }
  return "cold"
}

export function startChannelSwitchTimer(
  queryClient: QueryClient | null | undefined,
  surface: ChannelSwitchSurface,
  channelId: string,
  options?: { kind?: "channel" | "dm" | "forum"; registry?: CommunityDbRegistry | null },
): void {
  const isForum = options?.registry?.collections.channels.get(channelId)?.type === "forum"
  const kind = options?.kind ?? (isForum ? "forum" : undefined)
  const resolvedSurface = surface === "channel" && kind === "forum" ? "forum" : surface
  startAnalyticsTimer("nav", "channel.switch", {
    surface: resolvedSurface,
    target: resolveChannelSwitchTarget(queryClient, channelId, kind),
    matchId: channelId,
  })
}
