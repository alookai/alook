"use client"

import { useCallback, useMemo } from "react"
import {
  community_bots_tasks_detail_loading_aria,
} from "#paraglide/messages/community_bots_tasks_detail_loading_aria"
import { community_bots_tasks_detail_title } from "#paraglide/messages/community_bots_tasks_detail_title"
import {
  community_bots_tasks_detail_unavailable,
} from "#paraglide/messages/community_bots_tasks_detail_unavailable"
import {
  community_settings_server_notif_actor_self,
} from "#paraglide/messages/community_settings_server_notif_actor_self"
import { useQueryClient, type InfiniteData, type QueryClient } from "@tanstack/react-query"
import { createStore, useSelector } from "@tanstack/react-store"
import { runAcceptedMessageIntent } from "@/components/community/messages/list/message-channel-controller-send"
import type { ReplyTarget } from "@/components/community/messages/list/message-channel-controller-types"
import { useScopedMentionRoster } from "@/components/community/messages/composer/use-scoped-mention-roster"
import { CommunitySheet } from "@/components/community/shell/community-sheet"
import { Skeleton } from "@/components/ui/skeleton"
import { SkeletonGroup } from "@/components/ui/skeleton-group"
import { useOptionalCurrentUserId } from "@/contexts/community/current-user"
import { useFocusedMessageNavigation } from "@/contexts/community/desktop-tabs"
import { useSendMessage } from "@/hooks/community/mutations/messages"
import { useUploadFile } from "@/hooks/community/mutations/uploads"
import { BOT_STEER_ACK_EVENT } from "@alook/shared/analytics"
import {
  useAnalyticsOpenTimer,
  useFinishAnalyticsTimerOnPaint,
  useFinishFetchReadyAnalyticsTimer,
} from "@/hooks/community/use-analytics-timer"
import { useBotTaskDetail } from "@/hooks/community/use-bot-task-detail"
import { cancelAnalyticsTimer, classifyOperationError } from "@/lib/analytics-foundation"
import {
  finishBotSteerAck,
  startBotSteerAck,
} from "@/lib/community/analytics/bot-interaction-spans"
import {
  assertCommunityLiveSnapshotTokenCurrent,
  captureCommunityLiveSnapshotToken,
} from "@/lib/community-db/sync"
import {
  useCanonicalCommunityProfile,
  useOptionalCommunityDbRegistry,
} from "@/lib/community-db/projections"
import { avatarInitial } from "@/lib/community/media/avatar"
import { acceptMessageIntent } from "@/lib/community/messages/message-send-intent"
import {
  materializeIntent,
  type MessageOverlayIds,
  type MessageStreamScope,
} from "@/lib/community/messages/message-stream"
import { presentCanonicalMessage } from "@/lib/community/messages/message-wire"
import {
  optimisticallyUnblockBotTaskForUser,
  type BotTask,
  type BotTaskDetailResponse,
  type BotTasksResponse,
  type TaskDetailMsg,
} from "@/lib/community/models/bot-task"
import type { Member } from "@/lib/community/models/people"
import { dmHref } from "@/lib/community/navigation/community-route"
import { scheduleBotTaskDetailNewestRefresh } from "@/lib/community/ws/bot-task-detail-refresh"
import { communityKeys } from "@/lib/query-keys"
import { useCurrentChannelId, useUiHandlers } from "@/stores/community"
import { messageScopeKey } from "@/stores/community/message-stream-store"
import {
  TaskDetailView,
  type TaskDecisionCardSubmitInput,
  type TaskReplySendInput,
} from "./task-detail-view"

type OptimisticTaskUnblockHandle = {
  didChange: boolean
  restore: () => void
}

function replaceBotTaskInList(
  prev: BotTasksResponse | undefined,
  taskMessageId: string,
  next: BotTask,
  guard?: (current: BotTask) => boolean,
): BotTasksResponse | undefined {
  if (!prev?.tasks.length) return prev
  const idx = prev.tasks.findIndex((t) => t.messageId === taskMessageId)
  if (idx === -1 || (guard && !guard(prev.tasks[idx]!))) return prev
  const tasks = prev.tasks.slice()
  tasks[idx] = next
  return { ...prev, tasks }
}

function replaceBotTaskInDetail(
  prev: InfiniteData<BotTaskDetailResponse, string | null> | undefined,
  next: BotTask,
  guard?: (current: BotTask) => boolean,
): InfiniteData<BotTaskDetailResponse, string | null> | undefined {
  if (!prev?.pages.length || (guard && !guard(prev.pages[0]!.task))) return prev
  return { ...prev, pages: [{ ...prev.pages[0]!, task: next }, ...prev.pages.slice(1)] }
}

function applyOptimisticTaskUnblock(
  queryClient: QueryClient,
  taskMessageId: string,
  userId: string | null | undefined,
): OptimisticTaskUnblockHandle {
  let prevListTask: BotTask | undefined
  let nextListTask: BotTask | undefined
  queryClient.setQueryData<BotTasksResponse>(communityKeys.botTasks(), (prev) => {
    const current = prev?.tasks.find((t) => t.messageId === taskMessageId)
    const updated = current ? optimisticallyUnblockBotTaskForUser(current, userId) : null
    if (!current || !updated) return prev
    prevListTask = current
    nextListTask = updated
    return replaceBotTaskInList(prev, taskMessageId, updated)
  })

  let prevDetailTask: BotTask | undefined
  let nextDetailTask: BotTask | undefined
  queryClient.setQueryData<InfiniteData<BotTaskDetailResponse, string | null>>(
    communityKeys.botTaskDetail(taskMessageId),
    (prev) => {
      const current = prev?.pages[0]?.task
      const updated = current ? optimisticallyUnblockBotTaskForUser(current, userId) : null
      if (!current || !updated) return prev
      prevDetailTask = current
      nextDetailTask = updated
      return replaceBotTaskInDetail(prev, updated)
    },
  )

  const didChange = Boolean(nextListTask || nextDetailTask)
  const matchesOptimistic = (current: BotTask, prior: BotTask, expected: BotTask) =>
    current.updatedAt === prior.updatedAt && current.status === expected.status
  return {
    didChange,
    restore: () => {
      if (prevListTask && nextListTask) {
        const prior = prevListTask
        const expected = nextListTask
        queryClient.setQueryData<BotTasksResponse>(communityKeys.botTasks(), (prev) =>
          replaceBotTaskInList(prev, taskMessageId, prior, (c) => matchesOptimistic(c, prior, expected)),
        )
      }
      if (prevDetailTask && nextDetailTask) {
        const prior = prevDetailTask
        const expected = nextDetailTask
        queryClient.setQueryData<InfiniteData<BotTaskDetailResponse, string | null>>(
          communityKeys.botTaskDetail(taskMessageId),
          (prev) => replaceBotTaskInDetail(prev, prior, (c) => matchesOptimistic(c, prior, expected)),
        )
      }
    },
  }
}

type OverlayStateSlice = Pick<MessageOverlayIds, "outboxByNonce" | "liveIds">

const EMPTY_OVERLAY: OverlayStateSlice = {
  outboxByNonce: new Map(),
  liveIds: [],
}

const ABSENT_STREAM_STORE = createStore<{
  entries: ReadonlyMap<string, { state: OverlayStateSlice }>
}>({
  entries: new Map(),
})

type TaskDetailSheetProps = {
  messageId: string | null
  open: boolean
  embedded?: boolean
  previewData?: BotTaskDetailResponse
  previewMembers?: Member[]
  previewViewer?: { id: string; name: string; avatar: string }
  initialReplyTarget?: ReplyTarget | null
  onPreviewSend?: (input: TaskReplySendInput) => boolean
  onOpenChange: (open: boolean) => void
}

export function TaskDetailSheet({
  messageId,
  open,
  embedded = false,
  previewData,
  previewMembers,
  previewViewer,
  initialReplyTarget = null,
  onPreviewSend,
  onOpenChange,
}: TaskDetailSheetProps) {
  const queryClient = useQueryClient()
  const registry = useOptionalCommunityDbRegistry()
  const viewerId = useOptionalCurrentUserId()
  const viewerProfile = useCanonicalCommunityProfile(viewerId ?? undefined)
  const detail = useBotTaskDetail(open && !previewData ? messageId : null)
  const resolved = previewData ?? detail.data
  const trackTaskDetail = Boolean(open && !previewData && messageId)
  const detailError = detail.isError ? classifyOperationError(detail.error) : null
  useFinishAnalyticsTimerOnPaint(
    "task_detail.load",
    trackTaskDetail && (Boolean(resolved) || detail.isError),
    messageId ?? undefined,
    {
      matchId: messageId ?? undefined,
      chunkReady: trackTaskDetail,
      waiting: trackTaskDetail && !resolved && !detail.isError,
      ...(detailError ? { outcome: detailError.outcome, errorCode: detailError.errorCode } : {}),
    },
  )
  useAnalyticsOpenTimer(BOT_STEER_ACK_EVENT, trackTaskDetail, trackTaskDetail, messageId ?? undefined)
  useFinishFetchReadyAnalyticsTimer(BOT_STEER_ACK_EVENT, messageId, trackTaskDetail)
  const cached = messageId
    ? queryClient
        .getQueryData<BotTasksResponse>(communityKeys.botTasks())
        ?.tasks.find((t) => t.messageId === messageId)
    : undefined
  const task = resolved?.task ?? cached ?? null
  const currentChannelId = useCurrentChannelId()
  const uiHandlers = useUiHandlers()
  const openFocused = useFocusedMessageNavigation()
  const { mutateAsync: sendMessageAsync } = useSendMessage()
  const { mutateAsync: uploadFileAsync } = useUploadFile()

  const threadChannelId = resolved?.threadChannelId ?? null
  const replyChannelId =
    resolved && "replyChannelId" in resolved
      ? (resolved.replyChannelId ?? null)
      : (task?.channelId ?? null)
  const scopeForChannel = useCallback(
    (channelId: string): MessageStreamScope =>
      task?.serverId
        ? { kind: "channel", id: channelId, serverId: task.serverId }
        : { kind: "dm", id: channelId },
    [task?.serverId],
  )

  const primaryChannelId = replyChannelId ?? task?.channelId ?? null
  const secondaryChannelId =
    threadChannelId && threadChannelId !== primaryChannelId ? threadChannelId : null
  const primaryKey = primaryChannelId ? messageScopeKey(scopeForChannel(primaryChannelId)) : null
  const secondaryKey = secondaryChannelId
    ? messageScopeKey(scopeForChannel(secondaryChannelId))
    : null
  const streamStore = registry ? registry.runtime.messageStream : ABSENT_STREAM_STORE
  const primaryOverlay = useSelector(streamStore, (s) =>
    primaryKey ? (s.entries.get(primaryKey)?.state ?? EMPTY_OVERLAY) : EMPTY_OVERLAY,
  )
  const secondaryOverlay = useSelector(streamStore, (s) =>
    secondaryKey ? (s.entries.get(secondaryKey)?.state ?? EMPTY_OVERLAY) : EMPTY_OVERLAY,
  )

  const viewer = useMemo(() => {
    if (previewViewer) return previewViewer
    const name = viewerProfile?.name || community_settings_server_notif_actor_self()
    return {
      id: viewerId ?? "",
      name,
      avatar: viewerProfile?.avatar || avatarInitial(name),
    }
  }, [previewViewer, viewerId, viewerProfile?.avatar, viewerProfile?.name])

  const roster = useScopedMentionRoster({
    enabled: Boolean(open && !previewData && registry && resolved?.canReply && task),
    channelId: task?.channelId,
    parentChannelId: task?.parentChannelId,
    serverId: task?.serverId,
    channelType: task?.channelType,
    viewerUserId: viewerId,
    membersOverride: previewMembers,
  })

  const handleJump = useCallback(
    (target: BotTask) => {
      const jumpChannelId = replyChannelId ?? target.channelId
      const seq = jumpChannelId === target.channelId ? target.messageSeq : undefined
      if (jumpChannelId === currentChannelId && seq) {
        uiHandlers.jumpToSeq?.(seq)
      } else if (target.serverId) {
        if (openFocused && !seq) openFocused(target.serverId, jumpChannelId)
        else uiHandlers.navigate?.(target.serverId, jumpChannelId, seq ? { seq } : undefined)
      } else {
        uiHandlers.navigatePath?.(
          seq ? `${dmHref(jumpChannelId)}?seq=${seq}` : dmHref(jumpChannelId),
        )
      }
      onOpenChange(false)
    },
    [currentChannelId, onOpenChange, openFocused, replyChannelId, uiHandlers],
  )

  const runTaskIntent = useCallback(
    (
      nonce: string,
      targetTask: BotTask,
      targetChannelId: string,
      scope: MessageStreamScope,
      steerToken = 0,
      optimisticUnblock?: OptimisticTaskUnblockHandle,
    ) => {
      if (!registry) return
      const token = captureCommunityLiveSnapshotToken(queryClient, targetChannelId)
      const assertCommand = () =>
        assertCommunityLiveSnapshotTokenCurrent(queryClient, token, undefined)
      let sendFailed = false
      void runAcceptedMessageIntent({
        runtime: registry.runtime,
        assertCommand,
        messageScope: scope,
        nonce,
        uploadFileAsync,
        sendMessageAsync,
        channelId: targetChannelId,
        forumParentChannelId:
          targetChannelId !== targetTask.channelId ? targetTask.channelId : undefined,
        serverId: targetTask.serverId ?? null,
        viewer,
        unblockTaskMessageId: targetTask.messageId,
        onError: () => {
          sendFailed = true
        },
      }).finally(() => {
        try {
          assertCommand()
        } catch {
          optimisticUnblock?.restore()
          if (steerToken) cancelAnalyticsTimer(BOT_STEER_ACK_EVENT, steerToken, targetTask.messageId)
          return
        }
        let confirmedRow: ReturnType<typeof registry.collections.messages.get> | undefined
        for (const row of registry.collections.messages.values()) {
          if (row.channelId === targetChannelId && row.clientNonce === nonce) {
            confirmedRow = row
            break
          }
        }
        const inOutbox = registry.runtime.messageStream
          .get()
          .entries.get(messageScopeKey(scope))
          ?.state.outboxByNonce.has(nonce)
        if ((sendFailed || inOutbox) && !confirmedRow) {
          if (sendFailed) optimisticUnblock?.restore()
          else if (optimisticUnblock?.didChange) {
            void queryClient.invalidateQueries({
              queryKey: communityKeys.botTasks(),
              exact: true,
              refetchType: "active",
            })
          }
          if (steerToken) {
            finishBotSteerAck(targetTask.messageId, {
              outcome: "error",
              errorCode: "send_failed",
              token: steerToken,
            })
          }
          return
        }
        if (confirmedRow) {
          const replyRow = confirmedRow.replyToId
            ? registry.collections.messages.get(confirmedRow.replyToId)
            : undefined
          const confirmed: TaskDetailMsg = {
            ...presentCanonicalMessage(confirmedRow, replyRow),
            channelId: targetChannelId,
          }
          queryClient.setQueryData<InfiniteData<BotTaskDetailResponse, string | null>>(
            communityKeys.botTaskDetail(targetTask.messageId),
            (prev) => {
              if (!prev?.pages.length) return prev
              const head = prev.pages[0]!
              const alreadyPresent = head.replies.some(
                (r) =>
                  r.id === confirmed.id
                  || (confirmed.clientNonce && r.clientNonce === confirmed.clientNonce),
              )
              if (alreadyPresent) return prev
              return {
                ...prev,
                pages: [{ ...head, replies: [...head.replies, confirmed] }, ...prev.pages.slice(1)],
              }
            },
          )
        }
        scheduleBotTaskDetailNewestRefresh(queryClient, targetTask.messageId)
        if (optimisticUnblock?.didChange) {
          void queryClient.invalidateQueries({
            queryKey: communityKeys.botTasks(),
            exact: true,
            refetchType: "active",
          })
        }
      })
    },
    [queryClient, registry, sendMessageAsync, uploadFileAsync, viewer],
  )

  const handleAcceptSend = useCallback(
    (input: TaskReplySendInput): boolean => {
      if (!task || (!input.content.trim() && !input.attachments?.length)) return false
      const targetChannelId = input.targetChannelId ?? replyChannelId
      if (!targetChannelId) return false
      const safeReplyTo =
        input.replyTo && (!input.replyTo.channelId || input.replyTo.channelId === targetChannelId)
          ? input.replyTo
          : undefined
      if (previewData || !registry) {
        return onPreviewSend?.({ ...input, replyTo: safeReplyTo, targetChannelId }) ?? false
      }
      const scope = scopeForChannel(targetChannelId)
      const nonce = acceptMessageIntent(registry.runtime, scope, {
        content: input.content,
        attachments: input.attachments,
        mentionType: input.mentionType,
        author: viewer,
        replyTo: safeReplyTo,
      })
      if (!nonce) return false
      const optimisticUnblock = applyOptimisticTaskUnblock(queryClient, task.messageId, viewerId)
      const steerToken = task.status === "running" || task.status === "blocked"
        ? startBotSteerAck({
          surface: "task_detail",
          target: "task_reply",
          matchId: task.messageId,
        })
        : 0
      runTaskIntent(nonce, task, targetChannelId, scope, steerToken, optimisticUnblock)
      return true
    },
    [
      onPreviewSend,
      previewData,
      queryClient,
      registry,
      replyChannelId,
      runTaskIntent,
      scopeForChannel,
      task,
      viewer,
      viewerId,
    ],
  )

  const handleSubmitDecisionCard = useCallback(
    async (
      input: TaskDecisionCardSubmitInput,
    ): Promise<{ replyToId: string | null; queued?: boolean }> => {
      const targetChannelId = input.targetChannelId ?? replyChannelId
      if (!task || !targetChannelId || previewData || !registry) {
        throw new Error("Conversation is unavailable")
      }
      const token = captureCommunityLiveSnapshotToken(queryClient, targetChannelId)
      const assertCommand = () =>
        assertCommunityLiveSnapshotTokenCurrent(queryClient, token, undefined)
      const optimisticUnblock = applyOptimisticTaskUnblock(queryClient, task.messageId, viewerId)
      try {
        const result = await sendMessageAsync({
          assertCommand,
          serverId: task.serverId ?? null,
          channelId: targetChannelId,
          forumParentChannelId:
            targetChannelId !== task.channelId ? task.channelId : undefined,
          content: input.content,
          replyToId: input.messageId,
          ...(input.replyToSeq !== undefined ? { replyToSeq: input.replyToSeq } : {}),
          nonce: input.nonce,
          author: viewer,
          unblockTaskMessageId: task.messageId,
        })
        scheduleBotTaskDetailNewestRefresh(queryClient, task.messageId)
        if (optimisticUnblock.didChange) {
          void queryClient.invalidateQueries({
            queryKey: communityKeys.botTasks(),
            exact: true,
            refetchType: "active",
          })
        }
        return { replyToId: result?.message?.replyToId ?? input.messageId }
      } catch (error) {
        optimisticUnblock.restore()
        throw error
      }
    },
    [previewData, queryClient, registry, replyChannelId, sendMessageAsync, task, viewer, viewerId],
  )

  const handleRetryMessage = useCallback(
    (message: TaskDetailMsg) => {
      const targetChannelId = message.channelId ?? replyChannelId
      if (!registry || !task || !message.clientNonce || !targetChannelId) return
      const scope = scopeForChannel(targetChannelId)
      registry.runtime.messageStream.actions.dispatch(scope, {
        type: "retry",
        nonce: message.clientNonce,
      })
      const optimisticUnblock = applyOptimisticTaskUnblock(queryClient, task.messageId, viewerId)
      runTaskIntent(message.clientNonce, task, targetChannelId, scope, 0, optimisticUnblock)
    },
    [queryClient, registry, replyChannelId, runTaskIntent, scopeForChannel, task, viewerId],
  )

  const handleDismissMessage = useCallback(
    (message: TaskDetailMsg) => {
      const targetChannelId = message.channelId ?? replyChannelId
      if (!registry || !message.clientNonce || !targetChannelId) return
      registry.runtime.messageStream.actions.dispatch(scopeForChannel(targetChannelId), {
        type: "dismissFailed",
        nonce: message.clientNonce,
      })
    },
    [registry, replyChannelId, scopeForChannel],
  )

  const mergedReplies = useMemo(() => {
    const serverReplies = resolved?.replies ?? []
    const seenIds = new Set<string>([
      ...(resolved?.sourceMessage ? [resolved.sourceMessage.id] : []),
      ...serverReplies.map((m) => m.id),
    ])
    const seenNonces = new Set<string>(
      serverReplies.flatMap((m) => (m.clientNonce ? [m.clientNonce] : [])),
    )
    const relatedIds = new Set<string>([
      ...(task ? [task.messageId] : []),
      ...(resolved?.sourceMessage ? [resolved.sourceMessage.id] : []),
      ...serverReplies.map((m) => m.id),
    ])
    const oldestServerCreatedAt =
      resolved?.hasMoreOlder && serverReplies.length > 0
        ? serverReplies[0]!.createdAt
        : undefined
    const out: TaskDetailMsg[] = [...serverReplies]

    const collectOverlay = (
      overlay: OverlayStateSlice,
      channelId: string | null,
      isThread: boolean,
    ) => {
      if (registry) {
        for (const id of overlay.liveIds) {
          if (seenIds.has(id)) continue
          const row = registry.collections.messages.get(id)
          if (!row || row.deletedAt) continue
          if (channelId && row.channelId !== channelId) continue
          if (row.clientNonce && seenNonces.has(row.clientNonce)) continue
          if (oldestServerCreatedAt && row.createdAt < oldestServerCreatedAt) continue
          if (!isThread && !(row.replyToId && relatedIds.has(row.replyToId))) continue
          const replyRow = row.replyToId
            ? registry.collections.messages.get(row.replyToId)
            : undefined
          out.push({
            ...presentCanonicalMessage(row, replyRow),
            channelId: row.channelId,
          })
          seenIds.add(row.id)
          relatedIds.add(row.id)
          if (row.clientNonce) seenNonces.add(row.clientNonce)
        }
      }
      for (const intent of overlay.outboxByNonce.values()) {
        if (seenNonces.has(intent.nonce)) continue
        const replyToId = intent.message.replyTo?.id
        if (!isThread && !(replyToId && relatedIds.has(replyToId))) continue
        const materialized = materializeIntent(intent)
        out.push(channelId ? { ...materialized, channelId } : materialized)
        seenNonces.add(intent.nonce)
      }
    }

    collectOverlay(
      primaryOverlay,
      primaryChannelId,
      Boolean(threadChannelId && primaryChannelId === threadChannelId),
    )
    if (secondaryChannelId) {
      collectOverlay(secondaryOverlay, secondaryChannelId, true)
    }
    return out
  }, [
    primaryChannelId,
    primaryOverlay,
    registry,
    resolved?.hasMoreOlder,
    resolved?.replies,
    resolved?.sourceMessage,
    secondaryChannelId,
    secondaryOverlay,
    task,
    threadChannelId,
  ])

  return (
    <CommunitySheet
      open={open}
      onOpenChange={onOpenChange}
      title={community_bots_tasks_detail_title()}
      hideHeader
      embedded={embedded}
      bodyScrollable={false}
      bodyClassName="flex min-h-0 flex-1 flex-col overflow-hidden p-0"
    >
      {!previewData && detail.isError ? (
        <div className="flex flex-1 items-center justify-center px-4 py-12 text-xs text-muted-foreground">
          {community_bots_tasks_detail_unavailable()}
        </div>
      ) : task ? (
        <TaskDetailView
          key={task.messageId}
          task={task}
          sourceMessage={resolved?.sourceMessage ?? null}
          replies={mergedReplies}
          events={resolved?.events ?? []}
          canReply={Boolean((resolved?.canReply ?? false) && replyChannelId)}
          replyStatusResolved={Boolean(resolved)}
          reserveHeaderClose={!embedded}
          viewerUserId={viewerId}
          replyChannelId={replyChannelId}
          threadChannelId={threadChannelId}
          threadArchived={Boolean(resolved?.threadArchived)}
          hasMoreOlder={!previewData ? detail.hasMoreOlder : Boolean(previewData.hasMoreOlder)}
          isLoadingOlder={!previewData ? detail.isLoadingOlder : false}
          onLoadOlder={!previewData ? detail.loadOlder : undefined}
          members={roster.members}
          mentionCandidates={roster.mentionCandidates}
          initialReplyTarget={initialReplyTarget}
          onJumpToMessage={handleJump}
          onAcceptSend={handleAcceptSend}
          onSubmitDecisionCard={!previewData && registry ? handleSubmitDecisionCard : undefined}
          onRetryMessage={handleRetryMessage}
          onDismissMessage={handleDismissMessage}
          onPreviewImage={uiHandlers.previewImage}
          onPreviewAttachment={uiHandlers.previewAttachment}
          onOpenPage={uiHandlers.openPage}
        />
      ) : (
        <SkeletonGroup
          role="status"
          aria-label={community_bots_tasks_detail_loading_aria()}
          aria-busy="true"
          className="flex flex-col gap-3 p-4 pr-14"
        >
          <Skeleton className="h-5 w-20 rounded-full" />
          <Skeleton className="h-5 w-3/4 rounded" />
          <Skeleton className="h-4 w-1/2 rounded opacity-70" />
        </SkeletonGroup>
      )}
    </CommunitySheet>
  )
}
