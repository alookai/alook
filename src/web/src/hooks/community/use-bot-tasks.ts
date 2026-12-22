"use client"

import { useCallback, useContext, useMemo, useSyncExternalStore } from "react"
import { QueryClientContext, useQuery } from "@tanstack/react-query"
import { createStore, useSelector } from "@tanstack/react-store"
import type { BotTask, BotTaskEvent } from "@/lib/community/models/bot-task"
import { apiFetch } from "@/lib/api/client"
import { useOptionalCommunityDbRegistry } from "@/lib/community-db/projections"
import { botsOptions } from "@/lib/community/bots/bots"
import type { Msg } from "@/lib/community/models/message"
import { communityKeys } from "@/lib/query-keys"

export type BotTasksResponse = { tasks: BotTask[] }

export type BotTaskDetailResponse = {
  task: BotTask
  sourceMessage: Msg
  replies: Msg[]
  events: BotTaskEvent[]
  canReply: boolean
}

const EMPTY_TASKS: readonly BotTask[] = Object.freeze([])
const ABSENT_WS_STORE = createStore<{ botRuntimeHydrated: boolean }>({ botRuntimeHydrated: false })

export function useBotTasks({ enabled }: { enabled: boolean }) {
  const registry = useOptionalCommunityDbRegistry()
  const wsStore = registry?.runtime.ws ?? ABSENT_WS_STORE
  const botRuntimeHydrated = useSelector(enabled ? wsStore : ABSENT_WS_STORE, (s) => s.botRuntimeHydrated)
  const botsQuery = useQuery({ ...botsOptions(), enabled })
  const hasOwnedActiveBots = useMemo(
    () => (botsQuery.data?.bots ?? []).some((b) => b.isActive !== false),
    [botsQuery.data?.bots],
  )
  const queryEnabled = Boolean(enabled && hasOwnedActiveBots && botRuntimeHydrated)

  const query = useQuery<BotTasksResponse>({
    enabled: queryEnabled,
    queryKey: communityKeys.botTasks(),
    queryFn: async ({ signal }) => (await apiFetch<BotTasksResponse>("/api/community/bots/tasks", { signal })) ?? { tasks: [] },
    staleTime: Infinity,
    refetchOnWindowFocus: false,
    refetchOnMount: false,
  })

  return {
    tasks: query.data?.tasks ?? EMPTY_TASKS,
    isLoading: query.isLoading,
    hasData: query.data !== undefined,
  }
}

export function useBotTaskDetail(messageId: string | null | undefined) {
  return useQuery<BotTaskDetailResponse>({
    enabled: Boolean(messageId),
    queryKey: messageId ? communityKeys.botTaskDetail(messageId) : ["disabled-bot-task-detail"],
    queryFn: ({ signal }) =>
      apiFetch<BotTaskDetailResponse>(`/api/community/bots/tasks/${encodeURIComponent(messageId!)}`, { signal }),
    staleTime: 30_000,
    refetchOnWindowFocus: false,
  })
}

const NOOP_SUBSCRIBE = () => () => {}

export function useChannelBotTasksMap(channelId: string | null | undefined): ReadonlyMap<string, BotTask[]> | undefined {
  const queryClient = useContext(QueryClientContext)
  const subscribe = useCallback(
    (onStoreChange: () => void) => {
      if (!queryClient || !channelId) return NOOP_SUBSCRIBE()
      return queryClient.getQueryCache().subscribe((event) => {
        const key = event.query.queryKey
        if (key[0] === "community" && key[1] === "bot-tasks" && key.length === 2) {
          onStoreChange()
        }
      })
    },
    [channelId, queryClient],
  )
  const tasks = useSyncExternalStore(
    subscribe,
    () => (queryClient && channelId ? queryClient.getQueryData<BotTasksResponse>(communityKeys.botTasks())?.tasks : undefined),
    () => undefined,
  )
  return useMemo(() => {
    if (!channelId || !tasks?.length) return undefined
    let map: Map<string, BotTask[]> | undefined
    for (const task of tasks) {
      if (task.channelId !== channelId) continue
      map ??= new Map()
      map.set(task.messageId, [task])
    }
    return map
  }, [channelId, tasks])
}
