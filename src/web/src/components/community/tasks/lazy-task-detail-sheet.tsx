"use client"

import { useCallback, useContext } from "react"
import { QueryClientContext } from "@tanstack/react-query"
import { createStore, useSelector } from "@tanstack/react-store"
import { useDesktopPaneItem, useDesktopPaneRequest, useOpenDesktopPane } from "@/contexts/community/desktop-pane-context"
import { useAnalyticsOpenTimer, useStartAnalyticsTimerOnKey } from "@/hooks/community/use-analytics-timer"
import {
  registerOverlaySpanHooks,
  startTaskDetailOpenPointerDownTimer,
  startTaskDetailOpenTimer,
  type TaskDetailOpenSurface,
} from "@/lib/community/analytics/overlay-open-spans"
import { useOptionalCommunityDbRegistry } from "@/lib/community-db/projections"
import { formatTaskPlainText, type BotTasksResponse } from "@/lib/community/models/bot-task"
import { overlayLoad } from "@/lib/overlay-load"
import { createPreloadableLazy } from "@/lib/preloadable-lazy"
import { communityKeys } from "@/lib/query-keys"

const taskDetailSheetLazy = createPreloadableLazy(() => import("../shell/shell-overlays-bundle").then((m) => m.TaskDetailSheet))
const ABSENT_UI_STORE = createStore<{ activeTaskMessageId: string | null }>({ activeTaskMessageId: null })

export const preloadTaskDetailSheet = taskDetailSheetLazy.preload
export { startTaskDetailOpenPointerDownTimer, startTaskDetailOpenTimer, type TaskDetailOpenSurface }

registerOverlaySpanHooks("task_detail", {
  isLoaded: () => taskDetailSheetLazy.isLoaded(),
  preload: () => { void taskDetailSheetLazy.preload().catch(() => undefined) },
})

function TaskDetailPaneBody({ messageId, close }: { messageId: string; close: () => void }) {
  const active = Boolean(useDesktopPaneItem()?.active)
  return <taskDetailSheetLazy.Component messageId={messageId} open embedded onOpenChange={(next) => { if (!next) close() }} loadControl={overlayLoad(close, active)} />
}

export function LazyTaskDetailSheet() {
  const registry = useOptionalCommunityDbRegistry()
  const queryClient = useContext(QueryClientContext)
  const messageId = useSelector(registry ? registry.runtime.ui : ABSENT_UI_STORE, (s) => s.activeTaskMessageId)
  const openPane = useOpenDesktopPane()
  const close = useCallback(() => { registry?.runtime.ui.actions.setActiveTaskMessageId(null) }, [registry])
  useAnalyticsOpenTimer("task_detail.load", Boolean(messageId))
  useStartAnalyticsTimerOnKey(messageId, (activeId) => {
    const hasCachedDetail = Boolean(queryClient?.getQueryData(communityKeys.botTaskDetail(activeId)))
    startTaskDetailOpenTimer(activeId, undefined, hasCachedDetail)
  })
  const cachedTask = messageId && queryClient
    ? queryClient.getQueryData<BotTasksResponse>(communityKeys.botTasks())?.tasks.find((t) => t.messageId === messageId)
    : undefined

  useDesktopPaneRequest(openPane, messageId, () => ({
    key: `task:${messageId}`,
    title: cachedTask
      ? formatTaskPlainText(cachedTask.title, cachedTask.participants.map((p) => p.botName))
      : "Task",
    icon: "tasks",
    ...(cachedTask ? {
      scope: {
        serverId: cachedTask.serverId ?? null,
        channelId: cachedTask.channelId,
        ...(cachedTask.parentChannelId ? { parentChannelId: cachedTask.parentChannelId } : {}),
      },
    } : {}),
    body: (dismiss) => <TaskDetailPaneBody messageId={messageId!} close={dismiss} />,
  }), close)

  if (openPane || !messageId) return null
  return <taskDetailSheetLazy.Component messageId={messageId} open onOpenChange={(next) => { if (!next) close() }} loadControl={overlayLoad(close, true)} />
}
