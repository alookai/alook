import { verifiedArchivedForumEntry } from "@/lib/community/navigation/conversation-qualification"
import { refreshForumPostCounts } from "@/hooks/community/use-forum-post-counts"
import { pruneSidebarFollowingBots } from "@/lib/community/bots/bot-cache-lifecycle"


import { getCommunityDbRegistry } from "@/lib/community-db/collections"
import { getCommunityRuntime } from "@/stores/community/runtime"

import type {
  CommunityChannelMembershipChange,
  CommunityChannelPermissionChange,
  CommunityChannelPosterChange,
  CommunityMemberJoin,
  CommunityMemberLeave,
  CommunityMemberUpdate,
} from "@alook/shared"
import { communityKeys, isChannelScopedKey } from "@/lib/query-keys"

import { patchMemberWindows } from "@/hooks/community/use-server-members"
import {
  invalidateChannelAddableMembersForServer,
  patchChannelMemberWindowsOnServerLeave,
} from "@/hooks/community/use-channel-members"
import {
  isKnownNonForumSidebarChannel,
} from "@/hooks/community/use-forum-sidebar-threads"

import { channelMetadataOptions, captureChannelMetadataToken, isChannelMetadataTokenCurrent } from "@/lib/community/channels/channel-metadata"
import { runCommunityWsProjectionTransaction } from "./projection-transaction"
import type { MembershipEventContext } from "@/lib/community/ws/handler-context"
import { evictServerChannelScopes } from "./scope-eviction"

import { fenceChannelPermissions, refreshChannelScopeEntries, invalidateChannelRefDirectory, invalidateForumSidebar, invalidateInbox, invalidateInvitableFriends, invalidateServerDetail, invalidateServerMyPreferences, invalidateServersList } from "./invalidation-projections"
import {
  refreshServerReactionDetails,
  removeServerReactionDetails,
} from "./reaction-details-invalidation"
import {
  getCanonicalCommunityChannels,
  completeCommunityPublication,
  patchCanonicalCommunityChannel,
  retireCommunityChannelReading,
  setCanonicalCommunityChannelMember,
} from "@/lib/community-db/sync"
import { collectChannelScopeIds } from "@/lib/community-db/sync-retire"

function retireChannelAccess(event: { serverId: string | null; channelId: string }, context: MembershipEventContext) {
  const registry = getCommunityDbRegistry(context.queryClient)
  if (registry) retireCommunityChannelReading(registry, event.channelId, { reason: "read-denied", serverId: event.serverId })
}

function refreshChannelAccess(event: { serverId: string | null; channelId: string }, context: MembershipEventContext) {
  const { queryClient } = context
  const token = captureChannelMetadataToken(queryClient, event.channelId)
  const options = channelMetadataOptions(queryClient, event.serverId, event.channelId)
  const key = options.queryKey
  void (async () => {
    await queryClient.cancelQueries({ queryKey: key, exact: true })
    if (!isChannelMetadataTokenCurrent(token)) return
    try {
      await queryClient.query({ ...options, staleTime: 0, retry: false, select: undefined })
      if (!isChannelMetadataTokenCurrent(token)) return
      const channel = getCanonicalCommunityChannels(queryClient).find((row) => row.id === event.channelId && row.serverId === event.serverId)
      if (channel?.archived && !verifiedArchivedForumEntry(queryClient, channel)) await completeCommunityPublication(queryClient, () => runCommunityWsProjectionTransaction(queryClient, (projection) => retireChannelAccess(event, { ...context, projection })))
    } catch {}

  })()
}

export function handleChannelMembershipChange(event: CommunityChannelMembershipChange, context: MembershipEventContext) {
  const { queryClient, projection, viewerUserIdRef } = context
  const isViewer = event.userId === viewerUserIdRef.current
  setCanonicalCommunityChannelMember(queryClient, event.channelId, event.userId, event.relation, event.present, { event: true })
  if (event.relation === "access" || isViewer) {
    if (event.serverId) invalidateServerDetail(projection, event.serverId)
    else projection.invalidate("group-dm:membership-change", { queryKey: communityKeys.dms(), exact: true })
    invalidateChannelRefDirectory(projection, { serverId: event.serverId, channelId: event.channelId })
  }
  projection.fence("channel-roster", { queryKey: communityKeys.channelMembers(event.channelId, event.relation) })
  if (event.relation === "access") {
    projection.invalidate("channel-addable-members", { queryKey: communityKeys.channelAddableMembers(event.channelId) })
    if (!event.present) {
      const childIds = isViewer
        ? new Set<string>()
        : collectChannelScopeIds(queryClient, event.serverId, event.channelId)
      childIds.delete(event.channelId)
      pruneSidebarFollowingBots(queryClient, {
        botId: event.userId,
        serverId: event.serverId,
        channelIds: [event.channelId, ...childIds],
      })
      for (const childId of childIds) {
        setCanonicalCommunityChannelMember(queryClient, childId, event.userId, "notify", false, { event: true })
        projection.fence("channel-roster", { queryKey: communityKeys.channelMembers(childId, "notify") })
        projection.invalidate("thread-participants", { queryKey: communityKeys.threadParticipants(childId) })
      }
    }
  }
  if (event.relation === "notify") projection.invalidate("thread-participants", { queryKey: communityKeys.threadParticipants(event.channelId) })
  if (!isViewer) return
  if (event.serverId && event.relation === "access") refreshForumPostCounts(queryClient, event.serverId)
  if (event.present) invalidateInbox(projection)
  invalidateServersList(projection)
  if (event.serverId && !isKnownNonForumSidebarChannel(queryClient, event.serverId, event.channelId)) {
    invalidateForumSidebar(projection, event.serverId)
  }
  if (event.relation === "notify") {
    if (!event.present) {
      patchCanonicalCommunityChannel(
        queryClient,
        event.channelId,
        (row) => (row.pinnedAt ? { ...row, pinnedAt: null } : row),
        ["pinnedAt"],
      )
    }
    return
  }
  if (!event.present) retireChannelAccess(event, context)
  else getCommunityRuntime(queryClient).ws.actions.beginChannelMembershipChange(event.serverId, event.channelId)
  refreshChannelAccess(event, context)
}

export function handleChannelPosterChange(
  event: CommunityChannelPosterChange,
  context: MembershipEventContext,
) {
  context.projection.invalidate("channel-posters", {
    queryKey: communityKeys.channelPosters(event.channelId),
    exact: true,
  })
  context.projection.invalidate("channel-permissions", {
    queryKey: communityKeys.channelPermissions(event.channelId),
    exact: true,
  })
}

export function handleChannelPermissionChange(
  event: CommunityChannelPermissionChange,
  context: MembershipEventContext,
) {
  const permissionsKey = communityKeys.channelPermissions(event.channelId)
  const isViewer = event.userId === context.viewerUserIdRef.current
  if (isViewer) {
    fenceChannelPermissions(context.queryClient, context.projection, event.channelId)
  } else {
    context.projection.invalidate("channel-permissions", {
      queryKey: permissionsKey,
      exact: true,
    })
  }
  context.projection.invalidate("channel-posters", {
    queryKey: communityKeys.channelPosters(event.channelId),
    exact: true,
  })
  if (!isViewer) {
    if (event.permission === "none") {
      const channelIds = collectChannelScopeIds(context.queryClient, event.serverId, event.channelId)
      pruneSidebarFollowingBots(context.queryClient, {
        botId: event.userId,
        serverId: event.serverId,
        channelIds,
      })
    }
    return
  }
  invalidateServersList(context.projection)
  invalidateInbox(context.projection)
  if (event.serverId) {
    invalidateServerDetail(context.projection, event.serverId)
    invalidateChannelRefDirectory(context.projection, { serverId: event.serverId, channelId: event.channelId })
    if (!isKnownNonForumSidebarChannel(context.queryClient, event.serverId, event.channelId)) {
      invalidateForumSidebar(context.projection, event.serverId)
    }
    refreshForumPostCounts(context.queryClient, event.serverId)
  }
  if (event.permission === "none") {
    retireChannelAccess(event, context)
  } else {
    const ws = getCommunityRuntime(context.queryClient).ws
    for (const [scopeChannelId, scope] of ws.get().channelAccessScopes) {
      if (
        scope.revoked
        && scope.serverId === event.serverId
        && (scopeChannelId === event.channelId || scope.parentChannelId === event.channelId)
      ) {
        ws.actions.beginChannelMembershipChange(event.serverId, scopeChannelId)
      }
    }
    refreshChannelScopeEntries(context.queryClient, context.projection, event.channelId)
  }
  refreshChannelAccess(event, context)
}

function finishMemberEvent(
  event: CommunityMemberJoin | CommunityMemberLeave | CommunityMemberUpdate,
  { projection }: MembershipEventContext,
) {

  if (event.type !== "community:member.update") {
    invalidateInvitableFriends(projection, event.serverId)
    invalidateServerMyPreferences(projection, event.serverId)
  }
}

export function handleMemberJoin(
  event: CommunityMemberJoin,
  context: MembershipEventContext,
) {
  const { queryClient, viewerUserIdRef, projection, wsStore } = context
  patchMemberWindows(queryClient, event)
  invalidateChannelAddableMembersForServer(queryClient, event.serverId)
  if (event.online !== undefined) {
    const snapshot = wsStore.actions.beginPresenceSnapshot()
    wsStore.actions.seedPresence(snapshot, [[event.member.userId, event.online ? "online" : "offline"]])
  }
  refreshServerReactionDetails(queryClient, event.serverId)
  if (event.member.userId === viewerUserIdRef.current) {
    const viewerId = viewerUserIdRef.current
    if (viewerId) {
      getCommunityRuntime(context.queryClient).ws.actions.grantServerAccess(event.serverId)
    }
    invalidateChannelRefDirectory(projection, { serverId: event.serverId })
    invalidateServersList(projection)
    invalidateServerDetail(projection, event.serverId)
  }
  finishMemberEvent(event, context)
}

export function handleMemberLeave(
  event: CommunityMemberLeave,
  context: MembershipEventContext,
) {
  const { queryClient, viewerUserIdRef, projection } = context
  patchMemberWindows(queryClient, event)
  patchChannelMemberWindowsOnServerLeave(queryClient, event.serverId, event.userId)

  if (event.userId === viewerUserIdRef.current) {
    evictServerChannelScopes(queryClient, event.serverId)
    removeServerReactionDetails(queryClient, event.serverId)
    invalidateChannelRefDirectory(projection, { serverId: event.serverId })

    invalidateServersList(projection)
  } else {
    pruneSidebarFollowingBots(queryClient, { botId: event.userId, serverId: event.serverId })
    refreshServerReactionDetails(queryClient, event.serverId)
  }
  finishMemberEvent(event, context)
}

export function handleMemberUpdate(
  event: CommunityMemberUpdate,
  context: MembershipEventContext,
) {
  const { queryClient, projection } = context
  if (event.memberId === "" && !event.userId && Object.keys(event.changes).length === 0) {
    invalidateServerMyPreferences(projection, event.serverId)
    invalidateChannelAddableMembersForServer(queryClient, event.serverId)
    const channelIds = collectChannelScopeIds(queryClient, event.serverId)
    for (const query of queryClient.getQueryCache().getAll()) {
      const key = query.queryKey
      if (
        (isChannelScopedKey(key, "permissions") || isChannelScopedKey(key, "posters"))
        && channelIds.has(key[2])
      ) {
        void queryClient.invalidateQueries({ queryKey: key, exact: true }, { cancelRefetch: false })
      }
    }
    return
  }
  patchMemberWindows(queryClient, event)
  finishMemberEvent(event, context)
}
