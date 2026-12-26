import type { Query, QueryClient } from "@tanstack/react-query"
import { getCommunityDbRegistry } from "@/lib/community-db/collections"
import { communityKeys } from "@/lib/query-keys"
import { isSidebarFollowingBotsKey } from "@/hooks/community/use-channel-following-bots"
import type { CommunityWsProjectionTransaction } from "./projection-transaction"
import { channelRefTargetAffected, type ChannelRefTarget } from "@/lib/community/messages/channel-ref"

type ReferenceScope = { serverId?: string | null; channelId?: string }

export function refreshChannelScopeEntries(
  client: QueryClient,
  projection: CommunityWsProjectionTransaction,
  parentChannelId: string,
) {
  const registry = getCommunityDbRegistry(client)
  const predicate = ({ queryKey }: Query) => {
    const [, family, channelId, resource] = queryKey
    if (family !== "channel" || resource !== "entry" || typeof channelId !== "string") return false
    if (channelId === parentChannelId) return true
    const child = registry?.collections.channels.get(channelId)
    return child?.type === "thread" && child.parentChannelId === parentChannelId
  }
  const entries = { queryKey: communityKeys.all, predicate }
  client.removeQueries({ ...entries, type: "inactive" })
  projection.fence(`channel-scope-entry:${parentChannelId}`, { ...entries, type: "active" })
}

export function fenceChannelPermissions(
  client: QueryClient,
  projection: CommunityWsProjectionTransaction,
  channelId: string,
) {
  const permissionsKey = communityKeys.channelPermissions(channelId)
  client.removeQueries({
    queryKey: permissionsKey,
    exact: true,
    type: "inactive",
  })
  client.setQueryData(permissionsKey, (current: unknown) => (
    current && typeof current === "object" && "observed" in current && current.observed === false
      ? { ...current, observed: true }
      : current
  ))
  projection.fence("channel-permissions", {
    queryKey: permissionsKey,
    exact: true,
  })
}

export function invalidateChannelRefDirectory(
  projection: CommunityWsProjectionTransaction,
  scope?: ReferenceScope,
) {
  projection.invalidate("channel-ref-directory", {
    queryKey: communityKeys.channelRefDirectory(),
    exact: true,
  })
  invalidateChannelRefTargets(projection, scope)
}

export function invalidateChannelRefTargets(projection: CommunityWsProjectionTransaction, scope?: ReferenceScope) {
  projection.fence(`channel-ref-targets:${scope?.channelId ?? scope?.serverId ?? "all"}`, {
    queryKey: communityKeys.channelRefTargets(), predicate: query => channelRefTargetAffected((query.state.data as { target?: ChannelRefTarget } | undefined)?.target, scope),
  })
}

export function invalidateServerDetail(
  projection: CommunityWsProjectionTransaction,
  serverId: string,
) {
  projection.invalidate("server-detail", {
    queryKey: communityKeys.server(serverId),
    exact: true,
  })
}

export function invalidateServersList(
  projection: CommunityWsProjectionTransaction,
) {
  projection.invalidate("servers-list", {
    queryKey: communityKeys.servers(),
    exact: true,
  })
}

export function invalidateThreads(
  projection: CommunityWsProjectionTransaction,
  channelId: string,
) {
  projection.invalidate("threads", {
    queryKey: communityKeys.threads(channelId),
  })
}

export function invalidateChannelMessages(
  projection: CommunityWsProjectionTransaction,
  channelId: string,
) {
  projection.invalidate("channel-messages", {
    queryKey: communityKeys.channelMessages(channelId),
  })
}

export function invalidatePins(
  projection: CommunityWsProjectionTransaction,
  channelId: string,
) {
  projection.invalidate("pins", {
    queryKey: communityKeys.pins(channelId),
  })
}

export function invalidateChannelFollowingBots(
  projection: CommunityWsProjectionTransaction,
  _channelId: string,
  serverId?: string | null,
) {
  if (serverId) {
    projection.invalidate(`following-bots:server:${serverId}`, {
      queryKey: communityKeys.serverFollowingBots(serverId),
    })
  } else if (serverId === null) {
    projection.invalidate("following-bots:dms", {
      queryKey: communityKeys.dmFollowingBots(),
    })
  } else {
    projection.invalidate("following-bots:sidebar", {
      predicate: (query) => Array.isArray(query.queryKey) && isSidebarFollowingBotsKey(query.queryKey),
    })
  }
}

export function invalidateFriends(
  projection: CommunityWsProjectionTransaction,
) {
  projection.invalidate("friends", { queryKey: communityKeys.friends() })
}

export function invalidateInbox(
  projection: CommunityWsProjectionTransaction,
) {
  projection.invalidate("attention", { queryKey: communityKeys.accountAttention(), exact: true })
}

export function invalidateInvitableFriends(
  projection: CommunityWsProjectionTransaction,
  serverId: string,
) {
  projection.invalidate("invitable-friends", {
    queryKey: communityKeys.invitableFriends(serverId),
  })
}

export function invalidateServerMyPreferences(
  projection: CommunityWsProjectionTransaction,
  serverId: string,
) {
  projection.invalidate("server-my-preferences", {
    queryKey: communityKeys.serverMyPreferences(serverId),
    exact: true,
  })
  projection.invalidate("all-server-my-preferences", {
    queryKey: communityKeys.allServerMyPreferences(),
    exact: true,
  })
}

export function invalidateInvites(
  projection: CommunityWsProjectionTransaction,
  serverId: string,
) {
  projection.invalidate("invites", {
    queryKey: communityKeys.invites(serverId),
    exact: true,
  })
}

export function invalidateForumSidebar(projection: CommunityWsProjectionTransaction, serverId: string) {
  projection.fence("forum-sidebar-base", { queryKey: communityKeys.forumSidebarThreads(serverId), exact: true })
}
