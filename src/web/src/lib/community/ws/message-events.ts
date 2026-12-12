import { communityKeys } from "@/lib/query-keys"
import { invalidateBotSurfaces } from "@/hooks/community/use-bots"
import { getCommunityDbRegistry } from "@/lib/community-db/collections"
import { getCommunityRuntime } from "@/stores/community/runtime"
import {
  DECISION_CARD_MESSAGE_TYPE,
  WORK_TURN_NONCE_PREFIX,
  isAssignedDecisionCardForUser,
  type CommunityBotFollowUpdate,
  type CommunityMessageCreate,
  type CommunityMessageDelete,
  type CommunityMessageUpdated,
  type CommunityPinAdd,
  type CommunityPinRemove,
} from "@alook/shared"
import { markWorkThreadTurnPersisted } from "./work-events"
import { scheduleAccountAttentionReconcile } from "@/hooks/community/use-account-attention"

import {
  hasForumSidebarOwnershipEvidence,
  getForumSidebarBase,
  isForumSidebarParent,
  patchForumSidebarActivityExact,
} from "@/hooks/community/use-forum-sidebar-threads"
import { clearTypingIndicator, typingScopeKey } from "@/lib/community/messages/typing"
import type { CommunityWsHandlerContext } from "@/lib/community/ws/handler-context"
import { appendContiguousTailMessageToWindow, scheduleFocusedMessageGapRepair } from "@/lib/community/messages/message-reconcile"
import { armInboxReadReservationCandidate } from "@/hooks/community/inbox-read-reservation"
import {
  approvalProfilePatches,
  writeCommunityProfilePatches,
} from "@/lib/community/social/profile-seed"

import {
  invalidateChannelFollowingBots,
  invalidateForumSidebar,
  invalidateFriends,
  invalidatePins,
} from "@/lib/community/ws/invalidation-projections"
import {
  applyBotFollowUpdateToCache,
} from "@/hooks/community/use-channel-following-bots"
import { channelMetadataOptions } from "@/lib/community/channels/channel-metadata"
import { projectCommunityWsEventToDb } from "@/lib/community-db/sync"

function warmLiveForumChildOwner(
  queryClient: CommunityWsHandlerContext["queryClient"],
  event: CommunityMessageCreate,
) {
  if (
    !event.serverId
    || !event.parentChannelId
    || !isForumSidebarParent(queryClient, event.serverId, event.parentChannelId)
    || hasForumSidebarOwnershipEvidence(queryClient, event.serverId, event.channelId)
  ) return
  void queryClient.query({ ...channelMetadataOptions(queryClient, event.serverId, event.channelId), select: undefined })
    .catch(() => undefined)
}

export function handleMessageCreate(
  event: CommunityMessageCreate,
  {
    queryClient,
    wsStore,
    sub,
    viewerUserIdRef,
    matchesFocus,
    projection,
    contract,
  }: CommunityWsHandlerContext,
) {
  warmLiveForumChildOwner(queryClient, event)
  const viewerId = viewerUserIdRef.current
  const hasSeenMessage = wsStore.actions.hasSeenMessage(event.message.id)
  const isForeignFocused = event.message.authorId !== viewerId
    && event.message.type !== "system"
    && matchesFocus(event)
  const projected = projectCommunityWsEventToDb(queryClient, event, contract)
  if (!projected) return
  appendContiguousTailMessageToWindow(queryClient, event.channelId, projected)
  const workTurnId = event.message.clientNonce?.startsWith(WORK_TURN_NONCE_PREFIX)
    ? event.message.clientNonce.slice(WORK_TURN_NONCE_PREFIX.length)
    : (() => {
        const embed = event.message.embeds?.find(
          (entry): entry is { kind: "work_turn"; turnId: string } =>
            Boolean(entry && typeof entry === "object" && (entry as { kind?: unknown }).kind === "work_turn" && typeof (entry as { turnId?: unknown }).turnId === "string"),
        )
        return embed?.turnId
      })()
  if (workTurnId) {
    markWorkThreadTurnPersisted(queryClient, event.channelId, workTurnId, event.message.createdAt)
  }
  if (isForeignFocused && !hasSeenMessage) {
    armInboxReadReservationCandidate(queryClient, {
      channelId: event.channelId,
      lastMessageAt: event.message.createdAt,
      seq: event.message.seq,
    })
  }
  if (event.channelId === sub.channelId || event.channelId === sub.secondaryChannelId) {
    const channelRow = getCommunityDbRegistry(queryClient)?.collections.channels.get(event.channelId)
    const serverId = event.serverId
      ?? (channelRow ? channelRow.serverId : getCommunityRuntime(queryClient).ui.get().currentServerId)
    if (serverId) {
      void scheduleFocusedMessageGapRepair(
        queryClient,
        { kind: "channel", scopeId: event.channelId, serverId },
        event.message.seq,
      )
      getCommunityRuntime(queryClient).messageStream.actions.dispatch(
        { kind: "channel", id: event.channelId, serverId },
        { type: "wsMessage", message: projected },
      )
    } else if (event.channelId !== sub.dmConversationId) {
      void scheduleFocusedMessageGapRepair(
        queryClient,
        { kind: "dm", scopeId: event.channelId },
        event.message.seq,
      )
      getCommunityRuntime(queryClient).messageStream.actions.dispatch(
        { kind: "dm", id: event.channelId },
        { type: "wsMessage", message: projected },
      )
    }
  }
  if (event.channelId === sub.dmConversationId) {
    void scheduleFocusedMessageGapRepair(
      queryClient,
      { kind: "dm", scopeId: event.channelId },
      event.message.seq,
    )
    getCommunityRuntime(queryClient).messageStream.actions.dispatch(
      { kind: "dm", id: event.channelId },
      { type: "wsMessage", message: projected },
    )
  }
  // Replayed messages must not clear current typing; only the first delivery does.
  if (hasSeenMessage) return
  wsStore.actions.markSeenMessage(event.message.id)

  if (
    viewerId
    && event.message.authorId !== viewerId
    && event.message.type === DECISION_CARD_MESSAGE_TYPE
    && isAssignedDecisionCardForUser(event.message.embeds, viewerId, !event.serverId)
  ) {
    scheduleAccountAttentionReconcile(queryClient, {
      channelId: event.channelId,
      messageId: event.message.id,
    })
  }

  clearTypingIndicator(queryClient, typingScopeKey(event, sub), event.message.authorId)

  if (
    event.serverId &&
    event.parentChannelId &&
    isForumSidebarParent(queryClient, event.serverId, event.parentChannelId)
  ) {
    if (!getForumSidebarBase(queryClient, event.serverId).threads.some(thread => thread.id === event.channelId)) {
      invalidateForumSidebar(projection, event.serverId)
    }
    patchForumSidebarActivityExact(
      queryClient,
      event.serverId,
      event.channelId,
      event.parentChannelId,
      event.message.createdAt,
    )
  }

  // 3) Live channel-sidebar unread dot is NO LONGER flipped here.
  //    Unread is per-recipient and mute-gated on the server now, so it
  //    rides the dedicated `community:unread.bump` event (below) — a
  //    muted (`nothing`/unmentioned-`mentions`) channel must NOT light
  //    an unread dot even though its `message.create` still arrives
  //    (mute ≠ blindness: content syncs, the badge does not).

  // Note: no auto-mark-read here. See #3 — the
  // IntersectionObserver in `useChannelWatermark` advances the
  // read pointer when a message actually becomes visible in the
  // viewport. If the user is scrolled up reading history, their
  // pointer must stay put; the WS handler cannot know whether the
  // incoming message is on screen.

}

export function handlePinEvent(
  event: CommunityPinAdd | CommunityPinRemove,
  { projection }: CommunityWsHandlerContext,
) {
  invalidatePins(projection, event.channelId)
}

export function handleBotFollowUpdate(
  event: CommunityBotFollowUpdate,
  { queryClient, projection }: CommunityWsHandlerContext,
) {
  if (!applyBotFollowUpdateToCache(queryClient, event)) {
    invalidateChannelFollowingBots(projection, event.channelId, event.serverId)
  }
}

export function handleMessageUpdated(
  event: CommunityMessageUpdated,
  context: CommunityWsHandlerContext,
) {
  void writeCommunityProfilePatches(approvalProfilePatches(event.approval), getCommunityDbRegistry(context.queryClient), { event: true, resourceSeed: true })
  if (event.botCreation?.status === "approved") invalidateBotSurfaces(context.queryClient)
  if (event.serverSetup?.status === "approved") {
    void context.queryClient.invalidateQueries({ queryKey: communityKeys.servers(), exact: true }).catch(() => undefined)
  }
  if (event.botTrigger?.status === "approved") {
    void context.queryClient.invalidateQueries({ queryKey: communityKeys.botWebhooks(event.botTrigger.requesterId), exact: true }).catch(() => undefined)
  }

  if (event.approval && (event.approval.status !== "pending" || event.approval.waitingOn !== "you")) {
    invalidateFriends(context.projection)
  }
}

export function handleMessageDelete(
  event: CommunityMessageDelete,
  context: CommunityWsHandlerContext,
) {
  if (event.wasPinned) {
    invalidatePins(context.projection, event.channelId)
  }
  const registry = getCommunityDbRegistry(context.queryClient)
  const needsAttentionReconcile = !registry || (
    [...registry.collections.attentionScopes.values()].some(
      (scope) => scope.channelId === event.channelId && ((scope.unreadCount ?? 0) > 0 || scope.attentionCount > 0),
    )
    || [...registry.collections.attentionItems.values()].some(
      (item) => item.messageId === event.messageId,
    )
  )
  if (needsAttentionReconcile) {
    scheduleAccountAttentionReconcile(context.queryClient, {
      channelId: event.channelId,
      messageId: event.messageId,
    })
  }
}
