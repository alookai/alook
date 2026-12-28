import {
  isDesktop,
  isMobile,
  type CommunityFriendAccept,
  type CommunityFriendBlock,
  type CommunityFriendUnblock,
  type CommunityMessageMarkChanged,
  type CommunityFriendReject,
  type CommunityFriendRemove,
  type CommunityFriendRequest,
  type CommunityMentionCreate,
  type CommunityInboxChanged,
  type CommunityReadStateAdvanced,
  type CommunityUnreadBump,
} from "@alook/shared"
import type { SocialEventContext } from "@/lib/community/ws/handler-context"
import {
  invalidateFriends,
} from "./invalidation-projections"
import {
  projectReadStateEnvelope,
  reconcileAccountReadState,
} from "./read-state-reconciliation"
import { removeDmReactionDetails } from "./reaction-details-invalidation"
import { reconcileNonServerFriendBotVisibility } from "@/lib/community/bots/bot-cache-lifecycle"
import { reconcileNotificationSettings } from "@/hooks/community/use-notification-settings"
import { communityKeys } from "@/lib/query-keys"
import {
  clearDesktopSystemNotificationsForViewer,
  dismissDesktopSystemNotificationConversation,
  showDesktopSystemNotification,
} from "@/lib/community/notifications/desktop-system-notification"
import { resolveSystemNotificationCandidate } from "@/lib/community/notifications/system-notification-candidate"
import {
  clearMobileSystemNotificationsForViewer,
  dismissMobileSystemNotificationConversation,
} from "@/lib/community/notifications/mobile-system-notification"
import {
  clearWebSystemNotificationsForViewer,
  dismissWebSystemNotificationConversation,
  isWebNotificationsEnabled,
  showWebSystemNotification,
} from "@/lib/community/notifications/web-system-notification"
import { scheduleAccountAttentionReconcile } from "@/hooks/community/use-account-attention"
import { deferFocusedUnreadAttentionReconcile } from "@/hooks/community/inbox-read-reservation"
import { waitForInFlightOwnReadIfContiguous } from "@/hooks/community/read-coordinator"
import { getCommunityDbRegistry } from "@/lib/community-db/collections"
import { readCommunityCollectionRow } from "@/lib/community-db/write"
import { absorbPassiveUnreadBumpInMemory, applyCommunityDmBlockAccess } from "@/lib/community-db/sync"

export function handleReadStateAdvanced(
  event: CommunityReadStateAdvanced,
  context: SocialEventContext,
) {
  applyReadStateEnvelope(event, context)
}

function dismissAdvancedNativeConversations(
  viewerId: string,
  context: SocialEventContext,
  previousReadSeq: ReadonlyMap<string, number>,
  nextReadStates: ReadonlyArray<{ channelId: string; lastReadSeq: number }>,
) {
  if (context.viewerUserIdRef.current !== viewerId) return
  const registry = getCommunityDbRegistry(context.queryClient)
  for (const row of nextReadStates) {
    if (row.lastReadSeq <= (previousReadSeq.get(row.channelId) ?? 0)) continue
    if (isDesktop()) {
      const channel = registry?.collections.channels.get(row.channelId)
      if (!channel) continue
      const target = channel.type === "dm" || channel.type === "group_dm" || (channel.type === "thread" && !channel.serverId)
        ? { kind: "dm" as const, channelId: row.channelId }
        : channel.serverId
        ? { kind: "server" as const, serverId: channel.serverId, channelId: row.channelId }
        : null
      if (target) {
        void dismissDesktopSystemNotificationConversation(viewerId, target).catch(() => undefined)
      }
    } else if (isMobile()) {
      void dismissMobileSystemNotificationConversation(viewerId, row.channelId).catch(() => undefined)
    } else {
      void dismissWebSystemNotificationConversation(viewerId, row.channelId).catch(() => undefined)
    }
  }
}

function applyReadStateEnvelope(
  event: CommunityReadStateAdvanced | CommunityInboxChanged,
  context: SocialEventContext,
) {
  const viewerId = context.viewerUserIdRef.current
  const shouldDismissNative = Boolean(viewerId)
  const previousReadSeq = new Map<string, number>()
  if (shouldDismissNative) {
    const registry = getCommunityDbRegistry(context.queryClient)
    if (registry) {
      for (const row of registry.collections.readStates.values()) {
        previousReadSeq.set(row.channelId, row.lastReadSeq)
      }
    }
  }
  const runGapReconcile = () => {
    void reconcileAccountReadState(context.queryClient, {
      targetRevision: event.revision,
    }).then((snapshot) => {
      if (!shouldDismissNative || !viewerId || context.viewerUserIdRef.current !== viewerId) return
      if (event.type === "community:inbox.changed" && event.reason === "read_all") {
        if (isDesktop()) void clearDesktopSystemNotificationsForViewer(viewerId).catch(() => undefined)
        else if (isMobile()) void clearMobileSystemNotificationsForViewer(viewerId).catch(() => undefined)
        else void clearWebSystemNotificationsForViewer(viewerId).catch(() => undefined)
        return
      }
      dismissAdvancedNativeConversations(viewerId, context, previousReadSeq, snapshot.readStates)
    }).catch(() => undefined)
  }
  const outcome = projectReadStateEnvelope(context.queryClient, event)
  if (outcome === "gap") {
    const ownRead = event.type === "community:read_state.advanced"
      ? waitForInFlightOwnReadIfContiguous(context.queryClient, event.revision)
      : null
    if (ownRead) {
      void ownRead.then(() => {
        if (projectReadStateEnvelope(context.queryClient, event) === "gap") {
          runGapReconcile()
        }
      })
      return
    }
    runGapReconcile()
  }
}

export function handleInboxChanged(
  event: CommunityInboxChanged,
  context: SocialEventContext,
) {
  if (event.reason === "notification_policy") {
    void reconcileNotificationSettings(context.queryClient).then(() => scheduleAccountAttentionReconcile(context.queryClient)).catch(() => undefined)
  }
  applyReadStateEnvelope(event, context)
}

// Active recipients receive regular `unread.bump`; muted (`nothing`) and
// unmentioned `mentions`-only human recipients receive `passive: true` so the
// sidebar/picker dot updates without Inbox alerts or OS notifications.
export function handleUnreadBump(
  event: CommunityUnreadBump,
  context: SocialEventContext,
) {
  const {
    queryClient,
    sub,
    viewerUserIdRef,
    unreadBumpEvidence,
  } = context
  const viewerId = viewerUserIdRef.current
  if (event.userId === viewerId && viewerId) {
    const evidence = unreadBumpEvidence?.get(event)
    if (event.passive && absorbPassiveUnreadBumpInMemory(queryClient, event.channelId, evidence?.seq)) {
      return
    }
    const isSecondaryOnlyFocus = Boolean(
      sub?.secondaryChannelId
      && event.channelId === sub.secondaryChannelId
      && event.channelId !== sub.channelId
      && event.channelId !== sub.dmConversationId,
    )
    const deferredFocused = !event.passive
      && evidence?.seq !== undefined
      && Boolean(context.matchesFocus?.(event))
      && !isSecondaryOnlyFocus
      && deferFocusedUnreadAttentionReconcile(queryClient, {
        channelId: event.channelId,
        seq: evidence.seq,
        messageId: evidence.messageId,
      })
    if (!deferredFocused) {
      scheduleAccountAttentionReconcile(queryClient, { channelId: event.channelId, messageId: evidence?.messageId })
    }
    if (!event.passive && evidence) {
      const desktop = isDesktop()
      const web = !desktop && !isMobile() && isWebNotificationsEnabled(viewerId)
      if (desktop || web) {
        void resolveSystemNotificationCandidate(
          evidence.messageEvent,
          event,
          viewerId,
          queryClient,
        ).then((candidate) => {
          if (!candidate || viewerUserIdRef.current !== viewerId) return
          return desktop
            ? showDesktopSystemNotification(candidate)
            : showWebSystemNotification(candidate)
        }).catch(() => undefined)
      }
    }
  }
}

type FriendEvent =
  | CommunityFriendRequest
  | CommunityFriendAccept
  | CommunityFriendReject
  | CommunityFriendRemove
  | CommunityFriendBlock
  | CommunityFriendUnblock

export function handleFriendEvent(
  event: FriendEvent,
  { projection, queryClient }: SocialEventContext,
) {
  scheduleAccountAttentionReconcile(queryClient)
  if (event.type === "community:friend.request") {
    invalidateFriends(projection)
  } else {
    projection.fence("friends", {
      queryKey: communityKeys.friends(),
      exact: true,
    })
  }
  if (event.type === "community:friend.block") {
    const registry = getCommunityDbRegistry(queryClient)
    if (registry) {
      applyCommunityDmBlockAccess(registry, event.userId, true)
      reconcileNonServerFriendBotVisibility(registry, event.userId, "hide")
    }
    removeDmReactionDetails(queryClient)
  } else if (event.type === "community:friend.unblock") {
    const registry = getCommunityDbRegistry(queryClient)
    if (
      registry
      && (event.unblockedByViewer === true
        || !readCommunityCollectionRow(registry, "friendships", `blocked:${event.userId}`))
    ) {
      applyCommunityDmBlockAccess(registry, event.userId, false)
    }
  }
}

export function handleMessageMarkChanged(
  event: CommunityMessageMarkChanged,
  { queryClient }: SocialEventContext,
) {
  void queryClient.invalidateQueries({
    queryKey: communityKeys.messageMarked(event.messageId),
    exact: true,
    refetchType: "active",
  })
  void queryClient.invalidateQueries({
    queryKey: communityKeys.inboxMarked(),
    exact: true,
    refetchType: "active",
  })
}

export function handleMentionCreate(
  event: CommunityMentionCreate,
  {
    queryClient,
    viewerUserIdRef,
  }: SocialEventContext,
) {
  const viewerId = viewerUserIdRef.current
  if (!viewerId || event.userId !== viewerId) return
  scheduleAccountAttentionReconcile(queryClient, { channelId: event.channelId, messageId: event.messageId })
}
