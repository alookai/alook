import { refreshForumPostCounts } from "@/hooks/community/use-forum-post-counts"

import { getCommunityRuntime } from "@/stores/community/runtime"
import type { Query,QueryClient } from "@tanstack/react-query"
import { communityKeys } from "@/lib/query-keys"

import { clearLastChannel } from "@/lib/community/navigation/last-channel"
import { channelHref, dmHref } from "@/lib/community/navigation/community-route"
import type { PageCache } from "./cache"
import { removeOpenerMessageFromCache } from "./cache"
import type { ForumFeedPage } from "@/lib/community/channels/forum-feed-window"
import { removeForumPostFromFeed } from "@/lib/community/channels/forum-feed-window"
import type { InfiniteData } from "@tanstack/react-query"
import type { CommunityWsProjectionTransaction } from "./projection-transaction"
import { getCommunityDbRegistry } from "@/lib/community-db/collections"
import { purgeCommunityForumPost, publishCommunityDeletedForumPost, retireCommunityChannelReading, type CommunityFreshQueryProof } from "@/lib/community-db/sync"

export type ForumPostUnitIdentity = {
  serverId: string
  forumChannelId: string
  childChannelId: string
  openerMessageId: string
}

function evictForumPostUnitQueryCaches(
  queryClient: QueryClient,
  unit: ForumPostUnitIdentity,
  queries?: ReadonlySet<Query>,
) {
  const allowed = (query: Query) => !queries || queries.has(query)
  queryClient.setQueriesData<PageCache>(
    { queryKey: communityKeys.channelMessages(unit.forumChannelId), predicate: allowed },
    (cache) => removeOpenerMessageFromCache(cache, unit.openerMessageId),
  )
  queryClient.setQueriesData<InfiniteData<ForumFeedPage>>(
    { queryKey: communityKeys.forumFeeds(unit.forumChannelId), predicate: allowed },
    (cache) => removeForumPostFromFeed(
      cache,
      unit.childChannelId,
      unit.openerMessageId,
    ),
  )
  queryClient.removeQueries({
    queryKey: communityKeys.message(unit.openerMessageId),
    exact: true,
    predicate: allowed,
  })
}

export function projectForumPostUnitEviction(
  projection: CommunityWsProjectionTransaction,
  queryClient: QueryClient,
  unit: ForumPostUnitIdentity,
) {
  projection.project(() => {
    applyForumPostUnitClientEffects(queryClient, unit)
  })
}

/**
 * Idempotent success-side effects shared by the HTTP initiator and WS peers.
 * The initiator calls this after 204 so correctness never depends on receiving
 * its own fan-out frame; an eventual self frame simply converges again.
 */
export function applyForumPostUnitClientEffects(
  queryClient: QueryClient,
  unit: ForumPostUnitIdentity,
  options?: { queries?: ReadonlySet<Query>; assertView?: () => void; proof?: CommunityFreshQueryProof },
) {
  let viewCurrent = true
  try { options?.assertView?.() } catch { viewCurrent = false }
  const wasCurrent = getCommunityRuntime(queryClient).ui.get().currentChannelId === unit.childChannelId
  const registry = getCommunityDbRegistry(queryClient)
  if (registry) {
    if (options?.proof) {
      if (!publishCommunityDeletedForumPost(queryClient, unit, options.proof, options)) return false
    } else purgeCommunityForumPost(registry, unit)
  }
  evictForumPostUnitQueryCaches(queryClient, unit, options?.queries)
  refreshForumPostCounts(queryClient, unit.serverId)
  getCommunityRuntime(queryClient).messageStream.actions.dispatch({
    kind: "channel",
    id: unit.forumChannelId,
    serverId: unit.serverId,
  }, {
    type: "messageRemoved",
    messageId: unit.openerMessageId,
  })
  const store = getCommunityRuntime(queryClient).ui.get()
  if (wasCurrent && viewCurrent) {
    getCommunityRuntime(queryClient).ui.actions.setCurrentChannelId(unit.forumChannelId)
    clearLastChannel(unit.serverId)
    store.uiHandlers.replacePath?.(
      channelHref(unit.serverId, unit.forumChannelId),
    )
  }
  return true
}

export function applyChildThreadDeleteClientEffects(
  queryClient: QueryClient,
  thread: {
    channelId: string
    parentChannelId: string | null | undefined
    serverId: string | null
  },
) {
  const runtime = getCommunityRuntime(queryClient)
  const wasCurrent = runtime.ui.get().currentChannelId === thread.channelId
  const registry = getCommunityDbRegistry(queryClient)
  if (registry) {
    retireCommunityChannelReading(registry, thread.channelId, {
      reason: "resource-deleted",
      serverId: thread.serverId,
    })
  }
  if (wasCurrent && thread.parentChannelId) {
    runtime.ui.actions.setCurrentChannelId(thread.parentChannelId)
    if (thread.serverId) {
      clearLastChannel(thread.serverId)
      runtime.ui.get().uiHandlers.replacePath?.(channelHref(thread.serverId, thread.parentChannelId))
    } else {
      runtime.ui.get().uiHandlers.replacePath?.(dmHref(thread.parentChannelId))
    }
  }
}
