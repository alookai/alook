"use client"

import { useCallback } from "react"
import { useQueryClient } from "@tanstack/react-query"
import { CommunitySheet } from "@/components/community/shell/community-sheet"
import { Skeleton } from "@/components/ui/skeleton"
import { SkeletonGroup } from "@/components/ui/skeleton-group"
import { useBotTaskDetail, type BotTasksResponse } from "@/hooks/community/use-bot-tasks"
import { apiFetch } from "@/lib/api/client"
import { dmHref } from "@/lib/community/navigation/community-route"
import { communityKeys } from "@/lib/query-keys"
import { useCurrentChannelId, useUiHandlers } from "@/stores/community"
import { useFocusedMessageNavigation } from "@/contexts/community/desktop-tabs"
import { TaskDetailView } from "./task-detail-view"
import type { BotTask } from "./task-types"

export function TaskDetailSheet({
  messageId,
  open,
  embedded = false,
  onOpenChange,
}: {
  messageId: string | null
  open: boolean
  embedded?: boolean
  onOpenChange: (open: boolean) => void
}) {
  const queryClient = useQueryClient()
  const detailQuery = useBotTaskDetail(open ? messageId : null)
  const cachedTask = messageId
    ? queryClient.getQueryData<BotTasksResponse>(communityKeys.botTasks())?.tasks.find((t) => t.messageId === messageId)
    : undefined
  const task = detailQuery.data?.task ?? cachedTask ?? null
  const currentChannelId = useCurrentChannelId()
  const uiHandlers = useUiHandlers()
  const openFocused = useFocusedMessageNavigation()

  const handleJump = useCallback((target: BotTask) => {
    const seq = target.messageSeq
    if (target.channelId === currentChannelId && seq) {
      uiHandlers.jumpToSeq?.(seq)
    } else if (target.serverId) {
      if (openFocused && !seq) openFocused(target.serverId, target.channelId)
      else uiHandlers.navigate?.(target.serverId, target.channelId, seq ? { seq } : undefined)
    } else {
      const base = dmHref(target.channelId)
      uiHandlers.navigatePath?.(seq ? `${base}?seq=${seq}` : base)
    }
    onOpenChange(false)
  }, [currentChannelId, onOpenChange, openFocused, uiHandlers])

  const handleSendReply = useCallback(async (target: BotTask, content: string) => {
    await apiFetch(`/api/community/channels/${encodeURIComponent(target.channelId)}/messages`, {
      method: "POST",
      body: JSON.stringify({ content, replyToId: target.messageId }),
    })
    void queryClient.invalidateQueries({ queryKey: communityKeys.botTaskDetail(target.messageId) })
  }, [queryClient])

  return (
    <CommunitySheet
      open={open}
      onOpenChange={onOpenChange}
      title="Task"
      embedded={embedded}
      bodyClassName="flex min-h-0 flex-1 flex-col overflow-hidden p-0"
    >
      {task ? (
        <TaskDetailView
          task={task}
          sourceMessage={detailQuery.data?.sourceMessage ?? null}
          replies={detailQuery.data?.replies ?? []}
          events={detailQuery.data?.events ?? []}
          canReply={detailQuery.data?.canReply ?? false}
          onJumpToMessage={handleJump}
          onSendReply={handleSendReply}
        />
      ) : detailQuery.isError ? (
        <div className="flex flex-1 items-center justify-center px-4 py-12 text-xs text-muted-foreground">
          Task unavailable or no longer accessible.
        </div>
      ) : (
        <SkeletonGroup role="status" aria-label="Loading task" aria-busy="true" className="flex flex-col gap-3 p-4">
          <Skeleton className="h-5 w-20 rounded-full" />
          <Skeleton className="h-5 w-3/4 rounded" />
          <Skeleton className="h-4 w-1/2 rounded opacity-70" />
        </SkeletonGroup>
      )}
    </CommunitySheet>
  )
}
