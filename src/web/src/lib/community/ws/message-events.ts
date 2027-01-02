import { communityKeys, isBotTaskDetailKey } from "@/lib/query-keys"
import {
  markBotTaskDetailNotFound,
  scheduleBotTaskDetailNewestRefresh,
} from "./bot-task-detail-refresh"
import { invalidateBotSurfaces } from "@/hooks/community/use-bots"
import { getCommunityDbRegistry } from "@/lib/community-db/collections"
import { getCommunityRuntime } from "@/stores/community/runtime"
import {
  DECISION_CARD_MESSAGE_TYPE,
  isAssignedDecisionCardForUser,
  type CommunityBotFollowUpdate,
  type CommunityMessageCreate,
  type CommunityMessageDelete,
  type CommunityMessageUpdated,
  type CommunityPinAdd,
  type CommunityPinRemove,
} from "@alook/shared"
import { scheduleAccountAttentionReconcile } from "@/hooks/community/use-account-attention"

import {
  hasForumSidebarOwnershipEvidence,
  getForumSidebarBase,
  isForumSidebarParent,
  patchForumSidebarActivityExact,
} from "@/hooks/community/use-forum-sidebar-threads"
import { clearTypingIndicatorForChannel } from "@/lib/community/messages/typing"
import type { CommunityWsHandlerContext } from "@/lib/community/ws/handler-context"
import { appendContiguousTailMessageToWindow, scheduleFocusedMessageGapRepair } from "@/lib/community/messages/message-reconcile"
import { messageWindowIdentity } from "@/lib/community/messages/message-window"
import { messageScopeKey } from "@/stores/community/message-stream-store"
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
import { observeDesktopOnboardingSetupReplies } from "@/lib/community/desktop-onboarding-bridge"
import {
  isVisibleBotReplyAuthor,
  observeBotReplyFirstDelta,
} from "@/lib/community/analytics/bot-interaction-spans"
import { observeMessageSyncE2e } from "@/lib/community/analytics/core-message-e2e"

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

function shouldSkipRedundantOverlayDispatch(
  queryClient: CommunityWsHandlerContext["queryClient"],
  channelId: string,
  scope: { kind: "channel"; id: string; serverId: string } | { kind: "dm"; id: string },
  projected: { authorId?: string | null; clientNonce?: string | null },
  viewerId: string | null | undefined,
  appendedToWindow: boolean,
): boolean {
  if (!appendedToWindow) return false
  if (viewerId && projected.authorId === viewerId) return false
  if (projected.clientNonce && !projected.clientNonce.startsWith("srv:")) return false
  const overlayEntry = getCommunityRuntime(queryClient).messageStream.get().entries.get(messageScopeKey(scope))
  if (overlayEntry && overlayEntry.state.outboxByNonce.size > 0) return false
  for (const query of queryClient.getQueryCache().findAll({ queryKey: communityKeys.channelMessages(channelId) })) {
    const identity = messageWindowIdentity(query.queryKey)
    if (!identity) continue
    if (identity.initial.mode !== "newest" || identity.tag !== null) {
      if (query.getObserversCount() > 0) return false
    }
  }
  return true
}

const TASK_REPLY_CHAIN_MAX_DEPTH = 50
const MAX_DELETED_REPLY_TOMBSTONES = 100
const deletedTaskReplyIdsByClient = new WeakMap<
  CommunityWsHandlerContext["queryClient"],
  Map<string, Set<string>>
>()

function recordDeletedTaskReplyId(
  queryClient: CommunityWsHandlerContext["queryClient"],
  taskMessageId: string,
  deletedMessageId: string,
) {
  let byTask = deletedTaskReplyIdsByClient.get(queryClient)
  if (!byTask) {
    byTask = new Map()
    deletedTaskReplyIdsByClient.set(queryClient, byTask)
  }
  let ids = byTask.get(taskMessageId)
  if (!ids) {
    ids = new Set()
    byTask.set(taskMessageId, ids)
  }
  ids.add(deletedMessageId)
  if (ids.size > MAX_DELETED_REPLY_TOMBSTONES) {
    const oldest = ids.values().next().value
    if (oldest !== undefined) ids.delete(oldest)
  }
}

function pruneDeletedMessageFromOpenBotTaskDetails(
  queryClient: CommunityWsHandlerContext["queryClient"],
  deletedMessageId: string,
): Set<string> {
  const prunedTaskIds = new Set<string>()
  type DetailPage = { replies?: Array<{ id: string }> }
  for (const query of queryClient.getQueryCache().findAll({ queryKey: communityKeys.botTasks() })) {
    if (!isBotTaskDetailKey(query.queryKey)) continue
    const taskId = query.queryKey[2]
    queryClient.setQueryData<{ pages?: DetailPage[]; pageParams?: unknown[] } | undefined>(query.queryKey, (prev) => {
      if (!prev?.pages?.length) return prev
      let changed = false
      const nextPages = prev.pages.map((page) => {
        if (!page.replies?.some((r) => r.id === deletedMessageId)) return page
        changed = true
        return { ...page, replies: page.replies.filter((r) => r.id !== deletedMessageId) }
      })
      if (changed) {
        prunedTaskIds.add(taskId)
        recordDeletedTaskReplyId(queryClient, taskId, deletedMessageId)
      }
      return changed ? { ...prev, pages: nextPages } : prev
    })
  }
  return prunedTaskIds
}

type BotTaskDetailChannelEvent =
  | {
    kind: "create"
    channelId: string
    replyToId?: string | null
    authorId?: string | null
    viewerId?: string | null
    serverId?: string | null
  }
  | { kind: "update"; channelId: string; messageId: string }
  | { kind: "delete"; channelId: string; messageId: string; prunedTaskIds?: ReadonlySet<string> }

type CachedTaskDetailReply = {
  id: string
  channelId?: string | null
  replyToId?: string | null
  replyTo?: { id?: string | null } | null
}

type CachedTaskDetailPage = {
  task?: {
    messageId: string
    channelId: string
    serverId?: string | null
    participants?: readonly { botId?: string }[]
  }
  sourceMessage?: { replyToId?: string | null; replyTo?: { id?: string | null } | null } | null
  replies?: readonly CachedTaskDetailReply[]
  replyChannelId?: string | null
  threadChannelId?: string | null
  hasMoreOlder?: boolean
}

function isTaskParticipantBot(
  task: CachedTaskDetailPage["task"],
  botId: string | null | undefined,
): boolean {
  return Boolean(botId && task?.participants?.some((p) => p.botId === botId))
}

function matchesReplyChain(
  replyToId: string,
  taskMessageId: string,
  taskChannelId: string,
  pages: readonly CachedTaskDetailPage[],
  deletedReplyIds: ReadonlySet<string> | undefined,
  messages: { get: (id: string) => { replyToId?: string | null } | undefined } | undefined,
): boolean {
  const knownChainIds = new Set<string>(deletedReplyIds)
  for (const page of pages) {
    for (const r of page.replies ?? []) {
      knownChainIds.add(r.id)
      // Preserve parent-channel links across pre-deleted intermediate replies even without collections.messages.
      if (!r.channelId || r.channelId === taskChannelId) {
        if (r.replyToId) knownChainIds.add(r.replyToId)
        if (r.replyTo?.id) knownChainIds.add(r.replyTo.id)
      }
    }
  }
  const visited = new Set<string>()
  let cursor: string | null | undefined = replyToId
  for (let hop = 0; hop < TASK_REPLY_CHAIN_MAX_DEPTH && cursor; hop += 1) {
    if (cursor === taskMessageId || knownChainIds.has(cursor)) return true
    if (visited.has(cursor)) return false
    visited.add(cursor)
    cursor = messages?.get(cursor)?.replyToId
  }
  return false
}

function matchesLoadedTaskMessage(
  messageId: string,
  detail: CachedTaskDetailPage,
  pages: readonly CachedTaskDetailPage[],
): boolean {
  if (
    detail.sourceMessage?.replyToId === messageId
    || detail.sourceMessage?.replyTo?.id === messageId
  ) {
    return true
  }
  return pages.some((page) =>
    page.replies?.some(
      (r) => r.id === messageId || r.replyToId === messageId || r.replyTo?.id === messageId,
    ),
  )
}

function invalidateOpenChannelBotTaskDetails(
  queryClient: CommunityWsHandlerContext["queryClient"],
  event: BotTaskDetailChannelEvent,
) {
  const directMessageId = event.kind === "create" ? event.replyToId : event.messageId
  const isVisibleBot = event.kind === "create"
    && isVisibleBotReplyAuthor(queryClient, event.channelId, event.authorId, event.viewerId, event.serverId)
  const scheduleRefresh = (id: string, task?: CachedTaskDetailPage["task"]) => {
    const isSteerAck = event.kind === "create"
      && (isVisibleBot || isTaskParticipantBot(task, event.authorId))
    return isSteerAck
      ? scheduleBotTaskDetailNewestRefresh(queryClient, id, { steerAck: true })
      : scheduleBotTaskDetailNewestRefresh(queryClient, id)
  }
  if (directMessageId) {
    if (event.kind === "delete") {
      markBotTaskDetailNotFound(queryClient, directMessageId)
    } else {
      const directRaw = queryClient.getQueryData<CachedTaskDetailPage & { pages?: CachedTaskDetailPage[] }>(
        communityKeys.botTaskDetail(directMessageId),
      )
      const directTask = (directRaw?.pages?.[0] ?? directRaw)?.task
      scheduleRefresh(directMessageId, directTask)
    }
  }
  const registry = getCommunityDbRegistry(queryClient)
  const parentMsgId = registry?.collections.channels.get(event.channelId)?.parentMessageId
  const deletedByTask = deletedTaskReplyIdsByClient.get(queryClient)
  const eventMsgReplyToId = event.kind === "create"
    ? event.replyToId
    : registry?.collections.messages.get(event.messageId)?.replyToId
  for (const query of queryClient.getQueryCache().findAll({ queryKey: communityKeys.botTasks() })) {
    if (!isBotTaskDetailKey(query.queryKey) || query.getObserversCount() === 0) continue
    const raw = query.state.data as (CachedTaskDetailPage & { pages?: CachedTaskDetailPage[] }) | undefined
    const pages = raw?.pages?.length ? raw.pages : raw ? [raw] : []
    const detail = pages[0]
    if (!detail?.task || detail.task.messageId === directMessageId) continue

    const isDedicatedThread =
      detail.threadChannelId === event.channelId
      || (Boolean(detail.replyChannelId) && detail.replyChannelId !== detail.task.channelId && detail.replyChannelId === event.channelId)
      || (Boolean(parentMsgId) && detail.task.messageId === parentMsgId)
    if (isDedicatedThread) {
      scheduleRefresh(detail.task.messageId, detail.task)
      continue
    }
    if (detail.task.channelId !== event.channelId) continue

    const taskDeletedReplies = deletedByTask?.get(detail.task.messageId)
    if (event.kind === "create") {
      const isDirectDmBotReply =
        !detail.task.serverId
        && isTaskParticipantBot(detail.task, event.authorId)
      if (!event.replyToId) {
        if (isDirectDmBotReply) scheduleRefresh(detail.task.messageId, detail.task)
        continue
      }
      const hasUnloadedOlder = Boolean(pages[pages.length - 1]?.hasMoreOlder)
      if (
        hasUnloadedOlder
        || isDirectDmBotReply
        || matchesReplyChain(
          event.replyToId,
          detail.task.messageId,
          detail.task.channelId,
          pages,
          taskDeletedReplies,
          registry?.collections.messages,
        )
      ) {
        scheduleRefresh(detail.task.messageId, detail.task)
      }
      continue
    }

    if (
      (event.kind === "delete" && event.prunedTaskIds?.has(detail.task.messageId))
      || matchesLoadedTaskMessage(event.messageId, detail, pages)
      || (
        Boolean(eventMsgReplyToId)
        && matchesReplyChain(
          eventMsgReplyToId!,
          detail.task.messageId,
          detail.task.channelId,
          pages,
          taskDeletedReplies,
          registry?.collections.messages,
        )
      )
    ) {
      scheduleBotTaskDetailNewestRefresh(queryClient, detail.task.messageId)
    }
  }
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
  observeDesktopOnboardingSetupReplies(event.channelId, [projected])
  const appendedToWindow = appendContiguousTailMessageToWindow(queryClient, event.channelId, projected)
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
      const scope = { kind: "channel" as const, id: event.channelId, serverId }
      if (!shouldSkipRedundantOverlayDispatch(queryClient, event.channelId, scope, projected, viewerId, appendedToWindow)) {
        getCommunityRuntime(queryClient).messageStream.actions.dispatch(
          scope,
          { type: "wsMessage", message: projected },
        )
      }
    } else if (event.channelId !== sub.dmConversationId) {
      void scheduleFocusedMessageGapRepair(
        queryClient,
        { kind: "dm", scopeId: event.channelId },
        event.message.seq,
      )
      const scope = { kind: "dm" as const, id: event.channelId }
      if (!shouldSkipRedundantOverlayDispatch(queryClient, event.channelId, scope, projected, viewerId, appendedToWindow)) {
        getCommunityRuntime(queryClient).messageStream.actions.dispatch(
          scope,
          { type: "wsMessage", message: projected },
        )
      }
    }
  }
  if (event.channelId === sub.dmConversationId) {
    void scheduleFocusedMessageGapRepair(
      queryClient,
      { kind: "dm", scopeId: event.channelId },
      event.message.seq,
    )
    const scope = { kind: "dm" as const, id: event.channelId }
    if (!shouldSkipRedundantOverlayDispatch(queryClient, event.channelId, scope, projected, viewerId, appendedToWindow)) {
      getCommunityRuntime(queryClient).messageStream.actions.dispatch(
        scope,
        { type: "wsMessage", message: projected },
      )
    }
  }
  // Replayed messages must not clear current typing; only the first delivery does.
  if (hasSeenMessage) return
  wsStore.actions.markSeenMessage(event.message.id)
  if (matchesFocus(event)) observeMessageSyncE2e(queryClient, event, viewerId)
  observeBotReplyFirstDelta(queryClient, event.channelId, event.message.authorId, viewerId, event.serverId)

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

  clearTypingIndicatorForChannel(queryClient, event.channelId, event.message.authorId)
  invalidateOpenChannelBotTaskDetails(queryClient, {
    kind: "create",
    channelId: event.channelId,
    replyToId: event.message.replyToId ?? projected.replyTo?.id,
    authorId: event.message.authorId,
    viewerId,
    serverId: event.serverId,
  })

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

  // 3) Live sidebar/picker unread dots are driven by per-recipient
  //    `community:unread.bump` (active for Inbox/OS alerts, or `passive: true`
  //    for muted/unmentioned picker dots), not `message.create`.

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
  invalidateOpenChannelBotTaskDetails(context.queryClient, {
    kind: "update",
    channelId: event.channelId,
    messageId: event.messageId,
  })
}

export function handleMessageDelete(
  event: CommunityMessageDelete,
  context: CommunityWsHandlerContext,
) {
  if (event.wasPinned) {
    invalidatePins(context.projection, event.channelId)
  }
  const cachedBotTasks = context.queryClient.getQueryData<{ tasks?: Array<{ messageId: string }> }>(communityKeys.botTasks())
  if (cachedBotTasks?.tasks?.some((t) => t.messageId === event.messageId)) {
    void context.queryClient.invalidateQueries({ queryKey: communityKeys.botTasks(), exact: true, refetchType: "active" })
  }
  const prunedTaskIds = pruneDeletedMessageFromOpenBotTaskDetails(context.queryClient, event.messageId)
  invalidateOpenChannelBotTaskDetails(context.queryClient, {
    kind: "delete",
    channelId: event.channelId,
    messageId: event.messageId,
    prunedTaskIds,
  })
  const registry = getCommunityDbRegistry(context.queryClient)
  const needsAttentionReconcile = !registry || (
    [...registry.collections.attentionScopes.values()].some(
      (scope) => scope.channelId === event.channelId && (scope.ordinaryUnread || Boolean(scope.passiveUnread) || (scope.unreadCount ?? 0) > 0 || scope.attentionCount > 0),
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
