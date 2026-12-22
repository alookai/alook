"use client"

import { useCallback } from "react"
import { useQueryClient } from "@tanstack/react-query"
import { CommunitySheet } from "@/components/community/shell/community-sheet"
import { Skeleton } from "@/components/ui/skeleton"
import { SkeletonGroup } from "@/components/ui/skeleton-group"
import { useFocusedMessageNavigation } from "@/contexts/community/desktop-tabs"
import { useBotTaskDetail, type BotTaskDetailResponse, type BotTasksResponse } from "@/hooks/community/use-bot-tasks"
import { apiFetch, toastApiError } from "@/lib/api/client"
import type { BotTask } from "@/lib/community/models/bot-task"
import { dmHref, workThreadHref } from "@/lib/community/navigation/community-route"
import { communityKeys } from "@/lib/query-keys"
import { useCurrentChannelId, useUiHandlers } from "@/stores/community"
import { TaskDetailView } from "./task-detail-view"

export function TaskDetailSheet({ messageId, open, embedded = false, previewData, onOpenChange }: {
  messageId: string | null; open: boolean; embedded?: boolean; previewData?: BotTaskDetailResponse; onOpenChange: (open: boolean) => void
}) {
  const queryClient = useQueryClient()
  const detail = useBotTaskDetail(open && !previewData ? messageId : null)
  const resolved = previewData ?? detail.data
  const cached = messageId ? queryClient.getQueryData<BotTasksResponse>(communityKeys.botTasks())?.tasks.find((t) => t.messageId === messageId) : undefined
  const task = resolved?.task ?? cached ?? null
  const currentChannelId = useCurrentChannelId()
  const uiHandlers = useUiHandlers()
  const openFocused = useFocusedMessageNavigation()

  const handleJump = useCallback((target: BotTask) => {
    const seq = target.messageSeq
    if (target.channelId === currentChannelId && seq) uiHandlers.jumpToSeq?.(seq)
    else if (target.channelType === "work") {
      const base = workThreadHref(target.channelId)
      uiHandlers.navigatePath?.(seq ? `${base}?seq=${seq}` : base)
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
    try {
      await apiFetch(`/api/community/channels/${encodeURIComponent(target.channelId)}/messages`, {
        method: "POST",
        body: JSON.stringify({ content, replyToId: target.messageId }),
      })
      void queryClient.invalidateQueries({ queryKey: communityKeys.botTaskDetail(target.messageId), exact: true })
    } catch (err) {
      toastApiError(err, "Failed to send reply")
      throw err
    }
  }, [queryClient])

  return (
    <CommunitySheet open={open} onOpenChange={onOpenChange} title="Task" embedded={embedded} bodyScrollable={false} bodyClassName="flex min-h-0 flex-1 flex-col overflow-hidden p-0">
      {!previewData && detail.isError ? (
        <div className="flex flex-1 items-center justify-center px-4 py-12 text-xs text-muted-foreground">Task unavailable or no longer accessible.</div>
      ) : task ? (
        <TaskDetailView task={task} sourceMessage={resolved?.sourceMessage ?? null} replies={resolved?.replies ?? []} events={resolved?.events ?? []} canReply={resolved?.canReply ?? false} onJumpToMessage={handleJump} onSendReply={handleSendReply} />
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
