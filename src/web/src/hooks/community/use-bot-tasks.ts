"use client"

import {
  useCallback,
  useContext,
  useEffect,
  useMemo,
  useSyncExternalStore,
} from "react"
import {
  QueryClientContext,
  useQuery,
  useQueryClient,
  type QueryClient,
} from "@tanstack/react-query"
import type {
  BotTask,
  BotTasksResponse,
} from "@/lib/community/models/bot-task"
import { webSdk } from "@/lib/alook-sdk"
import { useOptionalCommunityDbRegistry } from "@/lib/community-db/projections"
import { botsOptions } from "@/lib/community/bots/bots"
import { communityKeys, isBotTasksKey } from "@/lib/query-keys"
import { useCommunityWsSelector } from "@/stores/community/ws-store"

const EMPTY_TASKS: readonly BotTask[] = Object.freeze([])

export function useBotTasks({ enabled, eager = false }: { enabled: boolean; eager?: boolean }) {
  const queryClient = useQueryClient()
  const ws = useOptionalCommunityDbRegistry()?.runtime.ws
  const botRuntimeHydrated = useCommunityWsSelector(ws, (s) => s.botRuntimeHydrated, { enabled })
  const hasBotTasks = useCommunityWsSelector(ws, (s) => s.hasBotTasks, { enabled })
  const botsQuery = useQuery({ ...botsOptions(), enabled })
  const hasOwnedActiveBots = useMemo(
    () => (botsQuery.data?.bots ?? []).some((b) => b.isActive !== false),
    [botsQuery.data?.bots],
  )
  const confirmedNoOwnedActiveBots = Boolean(
    enabled && botsQuery.data !== undefined && !hasOwnedActiveBots,
  )

  useEffect(() => {
    if (!confirmedNoOwnedActiveBots) return
    const key = communityKeys.botTasks()
    if (queryClient.isFetching({ queryKey: key, exact: true }) > 0) {
      void queryClient.cancelQueries({ queryKey: key, exact: true })
    }
    const existing = queryClient.getQueryData<BotTasksResponse>(key)
    if (existing && existing.tasks.length > 0) {
      queryClient.setQueryData<BotTasksResponse>(key, { tasks: [] })
    }
  }, [confirmedNoOwnedActiveBots, queryClient])

  const query = useQuery<BotTasksResponse>({
    enabled: Boolean(
      enabled
      && hasOwnedActiveBots
      && (eager || (botRuntimeHydrated && hasBotTasks)),
    ),
    queryKey: communityKeys.botTasks(),
    queryFn: async ({ signal }) =>
      (await webSdk.bots.listTasks<BotTasksResponse>({ signal })) ?? { tasks: [] },
    staleTime: Infinity,
    refetchOnWindowFocus: false,
    refetchOnMount: false,
  })

  return {
    tasks: confirmedNoOwnedActiveBots ? EMPTY_TASKS : (query.data?.tasks ?? EMPTY_TASKS),
    isLoading: query.isLoading || (eager && botsQuery.isLoading),
    hasData: query.data !== undefined,
  }
}

const NOOP_SUBSCRIBE = () => () => {}

function sameChannelTaskMap(
  prev: ReadonlyMap<string, BotTask> | undefined,
  next: ReadonlyMap<string, BotTask> | undefined,
): boolean {
  if (prev === next) return true
  if (!prev || !next || prev.size !== next.size) return false
  for (const [id, task] of next) {
    const prior = prev.get(id)
    if (
      !prior
      || prior.status !== task.status
      || prior.updatedAt !== task.updatedAt
      || prior.latestNote !== task.latestNote
      || prior.title !== task.title
      || prior.participants.length !== task.participants.length
    ) {
      return false
    }
  }
  return true
}

type ChannelTaskCacheEntry = {
  tasks: readonly BotTask[] | undefined
  map: ReadonlyMap<string, BotTask> | undefined
}
const channelMapCache = new WeakMap<QueryClient, Map<string, ChannelTaskCacheEntry>>()

function getStableChannelTasksMap(
  queryClient: QueryClient | undefined,
  channelId: string | null | undefined,
): ReadonlyMap<string, BotTask> | undefined {
  if (!queryClient || !channelId) return undefined
  const tasks = queryClient.getQueryData<BotTasksResponse>(communityKeys.botTasks())?.tasks
  let byChannel = channelMapCache.get(queryClient)
  if (!byChannel) {
    byChannel = new Map()
    channelMapCache.set(queryClient, byChannel)
  }
  const cached = byChannel.get(channelId)
  if (cached && cached.tasks === tasks) return cached.map
  let next: Map<string, BotTask> | undefined
  for (const task of tasks ?? EMPTY_TASKS) {
    if (task.channelId !== channelId) continue
    ;(next ??= new Map()).set(task.messageId, task)
  }
  const stable = cached && sameChannelTaskMap(cached.map, next) ? cached.map : next
  byChannel.set(channelId, { tasks, map: stable })
  return stable
}

export function useChannelBotTasksMap(
  channelId: string | null | undefined,
): ReadonlyMap<string, BotTask> | undefined {
  const queryClient = useContext(QueryClientContext)
  const subscribe = useCallback(
    (onStoreChange: () => void) => {
      if (!queryClient || !channelId) return NOOP_SUBSCRIBE()
      return queryClient.getQueryCache().subscribe(({ query }) => {
        if (isBotTasksKey(query.queryKey)) onStoreChange()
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
