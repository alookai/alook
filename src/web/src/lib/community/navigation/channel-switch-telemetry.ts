import type { QueryClient } from "@tanstack/react-query"
import { startAnalyticsTimer } from "@/lib/analytics-foundation"
import { startPointerDownAnalyticsTimer } from "@/lib/perf/pointerdown-timer"
import type { CommunityDbRegistry } from "@/lib/community-db/collections"
import { communityKeys } from "@/lib/query-keys"

export type ChannelSwitchTarget = "warm" | "cold"
export type ChannelSwitchSurface = "channel" | "dm" | "forum" | "server" | "desktop_tab"

function hasSettledQueryData(queryClient: QueryClient, queryKey: readonly unknown[]): boolean {
  if (typeof queryClient.getQueryCache !== "function") return false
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

function buildChannelSwitchMeta(
  queryClient: QueryClient | null | undefined,
  surface: ChannelSwitchSurface,
  channelId: string,
  options?: { kind?: "channel" | "dm" | "forum"; registry?: CommunityDbRegistry | null },
) {
  const isForum = options?.registry?.collections?.channels?.get(channelId)?.type === "forum"
  const kind = options?.kind ?? (isForum ? "forum" : undefined)
  const resolvedSurface = surface === "channel" && kind === "forum" ? "forum" : surface
  return {
    surface: resolvedSurface,
    target: resolveChannelSwitchTarget(queryClient, channelId, kind),
    matchId: channelId,
  }
}

export function startChannelSwitchPointerDownTimer(
  queryClient: QueryClient | null | undefined,
  surface: ChannelSwitchSurface,
  channelId: string,
  options?: { kind?: "channel" | "dm" | "forum"; registry?: CommunityDbRegistry | null },
): number {
  return startPointerDownAnalyticsTimer(
    "nav",
    "channel.switch",
    buildChannelSwitchMeta(queryClient, surface, channelId, options),
  )
}

export function startChannelSwitchTimer(
  queryClient: QueryClient | null | undefined,
  surface: ChannelSwitchSurface,
  channelId: string,
  options?: { kind?: "channel" | "dm" | "forum"; registry?: CommunityDbRegistry | null },
): void {
  startAnalyticsTimer("nav", "channel.switch", {
    ...buildChannelSwitchMeta(queryClient, surface, channelId, options),
    preservePointerDown: true,
  })
}
