"use client"

import { useCallback, useContext, useEffect, useMemo, useSyncExternalStore } from "react"
import { QueryClientContext, useQuery, type QueryClient } from "@tanstack/react-query"
import { createStore, useSelector } from "@tanstack/react-store"
import type { BotTask, BotTaskEvent } from "@/lib/community/models/bot-task"
import { useLatestRef } from "@/hooks/use-latest-ref"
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
const ABSENT_WS_STORE = createStore<{ botRuntimeHydrated: boolean; hasBotTasks: boolean }>({
  botRuntimeHydrated: false,
  hasBotTasks: false,
})

export function useBotTasks({ enabled }: { enabled: boolean }) {
  const registry = useOptionalCommunityDbRegistry()
  const wsStore = registry?.runtime.ws ?? ABSENT_WS_STORE
  const botRuntimeHydrated = useSelector(enabled ? wsStore : ABSENT_WS_STORE, (s) => s.botRuntimeHydrated)
  const hasBotTasks = useSelector(enabled ? wsStore : ABSENT_WS_STORE, (s) => s.hasBotTasks)
  const botsQuery = useQuery({ ...botsOptions(), enabled })
  const hasOwnedActiveBots = useMemo(
    () => (botsQuery.data?.bots ?? []).some((b) => b.isActive !== false),
    [botsQuery.data?.bots],
  )
  const queryEnabled = Boolean(enabled && hasOwnedActiveBots && botRuntimeHydrated && hasBotTasks)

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

function sameChannelTaskMap(prev: ReadonlyMap<string, BotTask> | undefined, next: ReadonlyMap<string, BotTask> | undefined): boolean {
  if (prev === next) return true
  if (!prev || !next || prev.size !== next.size) return false
  for (const [id, task] of next) {
    const prior = prev.get(id)
    if (!prior || prior.status !== task.status || prior.updatedAt !== task.updatedAt || prior.latestNote !== task.latestNote || prior.title !== task.title || prior.participants.length !== task.participants.length) {
      return false
    }
  }
  return true
}

const channelMapCache = new WeakMap<QueryClient, Map<string, { tasks: readonly BotTask[] | undefined; map: ReadonlyMap<string, BotTask> | undefined }>>()

function getStableChannelTasksMap(
  queryClient: QueryClient | undefined,
  channelId: string | null | undefined,
): ReadonlyMap<string, BotTask> | undefined {
  if (!queryClient || !channelId) return undefined
  const tasks = queryClient.getQueryData<BotTasksResponse>(communityKeys.botTasks())?.tasks
  let byChannel = channelMapCache.get(queryClient)
  if (!byChannel) { byChannel = new Map(); channelMapCache.set(queryClient, byChannel) }
  const cached = byChannel.get(channelId)
  if (cached && cached.tasks === tasks) return cached.map
  let next: Map<string, BotTask> | undefined
  if (tasks?.length) {
    for (const task of tasks) {
      if (task.channelId !== channelId) continue
      next ??= new Map()
      next.set(task.messageId, task)
    }
  }
  const stable = cached && sameChannelTaskMap(cached.map, next) ? cached.map : next
  byChannel.set(channelId, { tasks, map: stable })
  return stable
}

export function useChannelBotTasksMap(channelId: string | null | undefined): ReadonlyMap<string, BotTask> | undefined {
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
  return useSyncExternalStore(
    subscribe,
    () => getStableChannelTasksMap(queryClient, channelId),
    () => undefined,
  )
}

export function useEscapeKey(active: boolean, onEscape: () => void) {
  const latestRef = useLatestRef(onEscape)
  useEffect(() => {
    if (!active) return
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === "Escape") { e.stopPropagation(); latestRef.current() }
    }
    document.addEventListener("keydown", onKeyDown)
    return () => document.removeEventListener("keydown", onKeyDown)
  }, [active, latestRef])
}
