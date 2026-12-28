import { removeChannelFollowingBotsFromCache } from "@/hooks/community/use-channel-following-bots"
import { refreshForumPostCounts } from "@/hooks/community/use-forum-post-counts"
import { scheduleAccountAttentionReconcile } from "@/hooks/community/use-account-attention"
import { scheduleWarmForumFeedRefresh } from "@/hooks/community/use-forum-feed"
import { patchCachedAdminChannel } from "@/hooks/community/use-server-admin-channels"
import { scheduleBotTaskDetailNewestRefresh } from "@/lib/community/ws/bot-task-detail-refresh"
import { getCommunityRuntime } from "@/stores/community/runtime"
import type {
  CommunityCategoryCreate,
  CommunityCategoryDelete,
  CommunityCategoryReorder,
  CommunityCategoryUpdate,
  CommunityChannelCreate,
  CommunityChannelDelete,
  CommunityChannelReorder,
  CommunityChannelUpdate,
  CommunityChildChannelCreate,
  CommunityChildChannelUpdate,
  CommunityInviteCreate,
  CommunityServerDelete,
  CommunityServerUpdate,
  CommunityWsEvent,
} from "@alook/shared"
import { supportsSidebarThreads } from "@/lib/community/channels/forum-sidebar"
import { clearDmHasSidechatsFlag } from "@/lib/community/channels/dm-cache"
import { FORUM_ARCHIVE_TAG } from "@alook/shared"
import { communityKeys } from "@/lib/query-keys"
import {
  getCanonicalCommunityAttentionScopes,
  getCanonicalCommunityChannels,
} from "@/lib/community-db/sync"
import {
  grantForumSidebarChild,
  getForumSidebarBase,
  hasForumSidebarOwnershipEvidence,
  isForumSidebarParent,
  patchForumSidebarActivityExact,
  reconcileForumSidebarArchiveTag,
} from "@/hooks/community/use-forum-sidebar-threads"
import type { StructureTreeEventContext } from "@/lib/community/ws/handler-context"
import {
  applyChildThreadDeleteClientEffects,
  projectForumPostUnitEviction,
} from "./channel-scope-projection"
import { evictServerChannelScopes } from "./scope-eviction"
import {
  fenceChannelPermissions,
  refreshChannelScopeEntries,
  invalidateChannelMessages,
  invalidateForumSidebar,
  invalidateChannelRefDirectory,
  invalidateChannelRefTargets,
  invalidateInvites,
  invalidateServerDetail,
  invalidateServersList,
  invalidateThreads,
} from "./invalidation-projections"

export function handleChildChannelCreate(event: CommunityChildChannelCreate, { queryClient, projection }: StructureTreeEventContext) {
  invalidateChannelRefTargets(projection, { channelId: event.channel.id })
  const parent = getCanonicalCommunityChannels(queryClient).find(row => row.id === event.parentChannelId && supportsSidebarThreads(row.type))
  if (parent?.serverId) {
    invalidateForumSidebar(projection, parent.serverId)
    if (parent.type === "forum") {
      refreshForumPostCounts(queryClient, parent.serverId)
      scheduleWarmForumFeedRefresh(queryClient, parent.serverId, event.parentChannelId)
    }
  }
  projection.fence("threads", { queryKey: communityKeys.threads(event.parentChannelId) })
  if (event.parentMessageId) invalidateChannelMessages(projection, event.parentChannelId)
}

export function handleChildChannelUpdate(
  event: CommunityChildChannelUpdate,
  { queryClient, projection }: StructureTreeEventContext,
) {
  invalidateThreads(projection, event.parentChannelId)
  const changes = event.changes
  const forumParent = getCanonicalCommunityChannels(queryClient).find(row => row.id === event.parentChannelId && row.type === "forum")
  if (forumParent?.serverId) {
    if (changes.archived !== undefined || changes.tags !== undefined) {
      refreshForumPostCounts(queryClient, forumParent.serverId)
    }
    scheduleWarmForumFeedRefresh(queryClient, forumParent.serverId, event.parentChannelId)
  }
  if (changes.name !== undefined || changes.archived !== undefined || changes.tags !== undefined) invalidateChannelRefTargets(projection, { channelId: event.channelId })
  if (changes.tags !== undefined) {
    projection.fence("threads", {
      queryKey: communityKeys.threads(event.parentChannelId),
    })
    invalidateChannelMessages(projection, event.parentChannelId)
    projection.fence("forum-post-tags", {
      queryKey: communityKeys.forumTags(event.parentChannelId),
    })
  }
  const sidebarServerId = getCanonicalCommunityChannels(queryClient).find(row => row.id === event.parentChannelId && supportsSidebarThreads(row.type))?.serverId
  if (
    sidebarServerId &&
    isForumSidebarParent(queryClient, sidebarServerId, event.parentChannelId)
  ) {
    if (changes.archived === true || changes.archived === false) {
      void reconcileForumSidebarArchiveTag(
        queryClient,
        sidebarServerId,
        event.channelId,
        changes.archived,
      )
      if (
        changes.archived === false
        && !hasForumSidebarOwnershipEvidence(queryClient, sidebarServerId, event.channelId)
      ) {
        void grantForumSidebarChild(queryClient, sidebarServerId, event.channelId)
          .catch(() => undefined)
      }
    } else if (changes.tags !== undefined) {
      void reconcileForumSidebarArchiveTag(
        queryClient,
        sidebarServerId,
        event.channelId,
        (changes.tags ?? []).includes(FORUM_ARCHIVE_TAG),
      )
    } else if (changes.lastMessageAt) {
      if (!getForumSidebarBase(queryClient, sidebarServerId).threads.some(thread => thread.id === event.channelId)) {
        invalidateForumSidebar(projection, sidebarServerId)
      }
      patchForumSidebarActivityExact(
        queryClient,
        sidebarServerId,
        event.channelId,
        event.parentChannelId,
        changes.lastMessageAt,
      )
    }
  }
  if (changes.archived !== undefined) {
    const queryKey = communityKeys.conversationEntries(event.channelId)
    queryClient.removeQueries({ queryKey, type: "inactive" })
    projection.fence("forum-archive-transition", { queryKey, type: "active" })
  }
  const nextArchived = changes.archived ?? (
    changes.tags !== undefined ? Boolean(changes.tags?.includes(FORUM_ARCHIVE_TAG)) : undefined
  )
  if (nextArchived !== undefined) {
    type TaskDetailPage = {
      task?: { messageId: string; channelId: string }
      replyChannelId?: string | null
      threadChannelId?: string | null
      threadArchived?: boolean
    }
    for (const query of queryClient.getQueryCache().findAll({ queryKey: communityKeys.botTasks() })) {
      if (query.queryKey.length !== 3) continue
      const taskMessageId = typeof query.queryKey[2] === "string" ? query.queryKey[2] : null
      if (!taskMessageId) continue
      let matched = false
      queryClient.setQueryData<{ pages?: TaskDetailPage[]; pageParams?: unknown[] } | undefined>(
        query.queryKey,
        (prev) => {
          if (!prev?.pages?.length) return prev
          const hits = prev.pages.some((page) => (
            page.threadChannelId === event.channelId
            || page.replyChannelId === event.channelId
            || page.task?.channelId === event.channelId
          ))
          if (!hits) return prev
          matched = true
          return {
            ...prev,
            pages: prev.pages.map((page) => ({ ...page, threadArchived: nextArchived })),
          }
        },
      )
      if (matched) scheduleBotTaskDetailNewestRefresh(queryClient, taskMessageId)
    }
  }
  if (nextArchived === true) {
    removeChannelFollowingBotsFromCache(queryClient, event.channelId)
    const hasRelevantAttention = getCanonicalCommunityAttentionScopes(queryClient).some(
      (scope) =>
        (scope.channelId === event.parentChannelId || scope.channelId === event.channelId)
        && (scope.ordinaryUnread || Boolean(scope.passiveUnread) || scope.attentionCount > 0),
    )
    if (hasRelevantAttention) scheduleAccountAttentionReconcile(queryClient)
  } else if (nextArchived === false) {
    const existingChild = getCanonicalCommunityChannels(queryClient).find((row) => row.id === event.channelId)
    if (existingChild?.archived || existingChild?.tags.includes(FORUM_ARCHIVE_TAG)) {
      scheduleAccountAttentionReconcile(queryClient)
    }
  }
}

export function handleServerUpdate(
  event: CommunityServerUpdate,
  { projection }: StructureTreeEventContext,
) {
  invalidateChannelRefDirectory(projection, { serverId: event.serverId })

}

export function handleServerDelete(
  event: CommunityServerDelete,
  { queryClient, projection }: StructureTreeEventContext,
) {
  evictServerChannelScopes(queryClient, event.serverId, true)
  invalidateChannelRefDirectory(projection, { serverId: event.serverId })

  invalidateServersList(projection)
}

type ChannelEvent =
  | CommunityChannelCreate
  | CommunityChannelUpdate
  | CommunityChannelDelete
  | CommunityChannelReorder

export function handleChannelEvent(
  event: ChannelEvent,
  { queryClient, projection }: StructureTreeEventContext,
) {
  invalidateChannelRefDirectory(projection, { serverId: event.serverId, channelId: event.type === "community:channel.create" ? event.channel.id : "channelId" in event ? event.channelId : undefined })
  if (event.type === "community:channel.update" && event.serverId && (event.changes.defaultNotificationLevel !== undefined || typeof event.changes.name === "string")) {
    patchCachedAdminChannel(queryClient, event.serverId, event.channelId, {
      ...(typeof event.changes.name === "string" ? { name: event.changes.name } : {}),
      ...(event.changes.defaultNotificationLevel !== undefined ? { defaultNotificationLevel: event.changes.defaultNotificationLevel } : {}),
    })
  }
  if (
    event.type === "community:channel.update"
    && (event.changes.postingPolicy !== undefined || event.changes.botDefaultPermission !== undefined)
  ) {
    if (event.changes.postingPolicy !== undefined) {
      refreshChannelScopeEntries(queryClient, projection, event.channelId)
      fenceChannelPermissions(queryClient, projection, event.channelId)
    } else {
      const permissionsKey = communityKeys.channelPermissions(event.channelId)
      queryClient.removeQueries({ queryKey: permissionsKey, exact: true, type: "inactive" })
      projection.invalidate("channel-permissions", {
        queryKey: permissionsKey,
        exact: true,
      })
    }
  }

  if (event.type === "community:channel.delete") {
    const channels = getCanonicalCommunityChannels(queryClient)
    removeChannelFollowingBotsFromCache(queryClient, event.channelId, event.serverId)
    for (const row of channels) {
      if (row.parentChannelId === event.channelId) {
        removeChannelFollowingBotsFromCache(queryClient, row.id, event.serverId)
      }
    }
    const child = channels.find((row) => row.id === event.channelId && row.serverId === event.serverId && row.parentChannelId === event.parentChannelId)
    const parent = channels.find((row) => row.id === event.parentChannelId && row.serverId === event.serverId && row.type === "forum")
    const openerMessageId = event.parentMessageId ?? (parent ? child?.parentMessageId : undefined)
    if (event.parentChannelId && openerMessageId && event.serverId) {
      projectForumPostUnitEviction(projection, queryClient, {
        serverId: event.serverId,
        forumChannelId: event.parentChannelId,
        childChannelId: event.channelId,
        openerMessageId,
      })
      invalidateChannelMessages(projection, event.parentChannelId)
      invalidateThreads(projection, event.parentChannelId)
      projection.invalidate("forum-post-delete:tags", {
        queryKey: communityKeys.forumTags(event.parentChannelId),
        exact: true,
      })
    } else {
      applyChildThreadDeleteClientEffects(queryClient, {
        channelId: event.channelId,
        parentChannelId: event.parentChannelId,
        serverId: event.serverId,
      })
    }

    if (event.parentChannelId && !openerMessageId) {
      invalidateChannelMessages(projection, event.parentChannelId)
      invalidateThreads(projection, event.parentChannelId)
    }
    if (!event.serverId && event.parentChannelId && !channels.some(
      (row) => row.parentChannelId === event.parentChannelId && row.id !== event.channelId,
    )) {
      clearDmHasSidechatsFlag(queryClient, event.parentChannelId)
    }
  }
  if (event.serverId) {
    refreshForumPostCounts(queryClient, event.serverId)
    invalidateServerDetail(projection, event.serverId)
  } else {
    projection.invalidate("group-dm:channel-event", { queryKey: communityKeys.dms(), exact: true })
  }
}

type CategoryEvent =
  | CommunityCategoryCreate
  | CommunityCategoryUpdate
  | CommunityCategoryDelete
  | CommunityCategoryReorder

export function handleCategoryEvent(
  event: CategoryEvent,
  { projection }: StructureTreeEventContext,
) {
  invalidateChannelRefDirectory(projection, { serverId: event.serverId })
  invalidateServerDetail(projection, event.serverId)
}

export function handleInviteCreate(
  event: CommunityInviteCreate,
  { projection }: StructureTreeEventContext,
) {
  invalidateInvites(projection, event.serverId)
}

export function handleChannelPinChanged(
  event: Extract<CommunityWsEvent, { type: "community:channel_pin.changed" }>,
  { queryClient, projection }: StructureTreeEventContext,
) {
  const channels = getCanonicalCommunityChannels(queryClient)
  const channel = channels.find((row) => row.id === event.channelId)
  if (channel?.type === "dm" || channel?.type === "group_dm") return
  const uiState = getCommunityRuntime(queryClient).ui.get()
  const serverId = channel?.serverId ?? uiState.currentServerId
  if (channel?.parentChannelId) {
    invalidateThreads(projection, channel.parentChannelId)
    const parent = channels.find((row) => row.id === channel.parentChannelId)
    if (serverId && parent?.type === "forum") {
      scheduleWarmForumFeedRefresh(queryClient, serverId, channel.parentChannelId)
    }
  } else if (serverId && uiState.currentChannelId) {
    const activeChannel = channels.find((row) => row.id === uiState.currentChannelId && row.serverId === serverId)
    if (activeChannel?.type === "forum") {
      invalidateThreads(projection, activeChannel.id)
      scheduleWarmForumFeedRefresh(queryClient, serverId, activeChannel.id)
    } else if (activeChannel?.type === "text") {
      invalidateThreads(projection, activeChannel.id)
    }
  }
  if (serverId) {
    invalidateForumSidebar(projection, serverId)
  }
}
