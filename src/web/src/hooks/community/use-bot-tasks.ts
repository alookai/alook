"use client"

import {
  useCallback,
  useContext,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useSyncExternalStore,
} from "react"
import {
  QueryClientContext,
  useInfiniteQuery,
  useQuery,
  useQueryClient,
  type InfiniteData,
  type QueryClient,
} from "@tanstack/react-query"
import { createStore, useSelector } from "@tanstack/react-store"
import type {
  BotTask,
  BotTaskDetailResponse,
  BotTaskEvent,
  BotTasksResponse,
  TaskDetailMsg,
} from "@/lib/community/models/bot-task"
import { webSdk } from "@/lib/alook-sdk"
import { ApiError, CommunityResourceError } from "@/lib/errors"
import { useOptionalCommunityDbRegistry } from "@/lib/community-db/projections"
import { botsOptions } from "@/lib/community/bots/bots"
import {
  cancelBotTaskDetailRefresh,
  fetchBotTaskDetailPage,
} from "@/lib/community/ws/bot-task-detail-refresh"
import { communityKeys } from "@/lib/query-keys"

const EMPTY_TASKS: readonly BotTask[] = Object.freeze([])
const ABSENT_WS_STORE = createStore<{ botRuntimeHydrated: boolean; hasBotTasks: boolean }>({
  botRuntimeHydrated: false,
  hasBotTasks: false,
})

export function pruneBotTasksForRemovedBots(
  queryClient: QueryClient,
  removedBotIds: readonly string[],
): boolean {
  if (removedBotIds.length === 0) return false
  const removed = new Set(removedBotIds)
  const key = communityKeys.botTasks()
  let changed = false
  queryClient.setQueryData<BotTasksResponse>(key, (prev) => {
    if (!prev?.tasks?.length) return prev
    const nextTasks: BotTask[] = []
    for (const task of prev.tasks) {
      const nextParticipants = task.participants.filter((p) => !removed.has(p.botId))
      if (nextParticipants.length === task.participants.length) {
        nextTasks.push(task)
        continue
      }
      changed = true
      if (nextParticipants.length > 0) {
        nextTasks.push({ ...task, participants: nextParticipants })
      }
    }
    return changed ? { ...prev, tasks: nextTasks } : prev
  })
  return changed
}

export function useBotTasks({ enabled }: { enabled: boolean }) {
  const queryClient = useQueryClient()
  const wsStore = useOptionalCommunityDbRegistry()?.runtime.ws ?? ABSENT_WS_STORE
  const botRuntimeHydrated = useSelector(enabled ? wsStore : ABSENT_WS_STORE, (s) => s.botRuntimeHydrated)
  const hasBotTasks = useSelector(enabled ? wsStore : ABSENT_WS_STORE, (s) => s.hasBotTasks)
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
    enabled: Boolean(enabled && hasOwnedActiveBots && botRuntimeHydrated && hasBotTasks),
    queryKey: communityKeys.botTasks(),
    queryFn: async ({ signal }) =>
      (await webSdk.bots.listTasks<BotTasksResponse>({ signal })) ?? { tasks: [] },
    staleTime: Infinity,
    refetchOnWindowFocus: false,
    refetchOnMount: false,
  })

  return {
    tasks: confirmedNoOwnedActiveBots ? EMPTY_TASKS : (query.data?.tasks ?? EMPTY_TASKS),
    isLoading: query.isLoading,
    hasData: query.data !== undefined,
  }
}

function mergeTaskDetailPages(
  data: InfiniteData<BotTaskDetailResponse, string | null> | undefined,
): BotTaskDetailResponse | undefined {
  const pages = data?.pages
  if (!pages?.length) return undefined
  const newest = pages[0]!
  const oldest = pages[pages.length - 1]!
  const repliesById = new Map<string, TaskDetailMsg>()
  const eventsById = new Map<string, BotTaskEvent>()
  for (let i = pages.length - 1; i >= 0; i -= 1) {
    for (const r of pages[i]!.replies) repliesById.set(r.id, r)
    for (const e of pages[i]!.events) eventsById.set(e.id, e)
  }
  return {
    ...newest,
    replies: [...repliesById.values()],
    events: [...eventsById.values()],
    hasMoreOlder: Boolean(oldest.hasMoreOlder && oldest.nextBeforeCursor),
    nextBeforeCursor: oldest.nextBeforeCursor ?? null,
  }
}

export function useBotTaskDetail(messageId: string | null | undefined) {
  const queryClient = useQueryClient()
  const queryKey = useMemo(
    () => (messageId ? communityKeys.botTaskDetail(messageId) : (["disabled-bot-task-detail"] as const)),
    [messageId],
  )
  const query = useInfiniteQuery<
    BotTaskDetailResponse,
    Error,
    InfiniteData<BotTaskDetailResponse, string | null>,
    readonly unknown[],
    string | null
  >({
    enabled: Boolean(messageId),
    queryKey,
    initialPageParam: null,
    queryFn: ({ pageParam, signal }) => {
      const surface = pageParam
        ? "older"
        : queryClient.getQueryData(queryKey)
          ? "refresh"
          : "initial"
      return fetchBotTaskDetailPage(messageId!, pageParam, signal, surface)
    },
    getNextPageParam: (lastPage) =>
      lastPage.hasMoreOlder && lastPage.nextBeforeCursor ? lastPage.nextBeforeCursor : undefined,
    staleTime: 0,
    refetchOnMount: "always",
    refetchOnWindowFocus: false,
    retry: (failureCount, err) => {
      if ((err instanceof ApiError || err instanceof CommunityResourceError) && err.status === 404) {
        return false
      }
      const defaultRetry = queryClient.getDefaultOptions().queries?.retry
      return defaultRetry === false ? false : failureCount < (typeof defaultRetry === "number" ? defaultRetry : 1)
    },
  })

  useEffect(() => {
    if (!messageId) return undefined
    return () => {
      const cached = queryClient.getQueryCache().find({ queryKey, exact: true })
      if (!cached || cached.getObserversCount() === 0) {
        cancelBotTaskDetailRefresh(queryClient, messageId)
      }
    }
  }, [messageId, queryClient, queryKey])

  const merged = useMemo(() => mergeTaskDetailPages(query.data), [query.data])
  const { hasNextPage, isFetchingNextPage, fetchNextPage } = query
  const loadOlder = useCallback(() => {
    if (hasNextPage && !isFetchingNextPage) void fetchNextPage()
  }, [fetchNextPage, hasNextPage, isFetchingNextPage])

  return {
    data: merged,
    isLoading: query.isLoading,
    isError: query.isError,
    hasMoreOlder: Boolean(merged?.hasMoreOlder),
    isLoadingOlder: isFetchingNextPage,
    loadOlder,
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
        if (
          query.queryKey[0] === "community"
          && query.queryKey[1] === "bot-tasks"
          && query.queryKey.length === 2
        ) {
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

type TaskTimelineScrollAnchorOptions = {
  taskId: string
  firstTimelineId: string | null
  lastTimelineId: string | null
  timelineLength: number
  hasMoreOlder: boolean
  isLoadingOlder: boolean
  onLoadOlder?: () => void
}

export function useTaskTimelineScrollAnchor({
  taskId,
  firstTimelineId,
  lastTimelineId,
  timelineLength,
  hasMoreOlder,
  isLoadingOlder,
  onLoadOlder,
}: TaskTimelineScrollAnchorOptions) {
  const viewportRef = useRef<HTMLDivElement>(null)
  const rafRef = useRef<number | null>(null)
  const stateRef = useRef({
    taskId: "" as string,
    placed: false,
    firstId: null as string | null,
    lastId: null as string | null,
    height: 0,
    top: 0,
    nearBottom: true,
    pendingPrepend: false,
    wasLoading: false,
  })

  useEffect(() => {
    return () => {
      if (rafRef.current !== null) cancelAnimationFrame(rafRef.current)
    }
  }, [])

  useLayoutEffect(() => {
    const el = viewportRef.current
    if (!el) return
    const s = stateRef.current
    if (s.taskId !== taskId) {
      Object.assign(s, {
        taskId,
        placed: false,
        firstId: null,
        lastId: null,
        height: 0,
        top: 0,
        nearBottom: true,
        pendingPrepend: false,
        wasLoading: false,
      })
    }
    if (!s.placed && timelineLength > 0) {
      el.scrollTop = el.scrollHeight
      s.placed = true
    } else if (s.placed && s.pendingPrepend && firstTimelineId && s.firstId && firstTimelineId !== s.firstId) {
      const delta = el.scrollHeight - s.height
      if (delta > 0) el.scrollTop = s.top + delta
      s.pendingPrepend = false
    } else if (s.placed && lastTimelineId && s.lastId && lastTimelineId !== s.lastId && s.nearBottom) {
      el.scrollTop = el.scrollHeight
    }
    if (s.wasLoading && !isLoadingOlder) s.pendingPrepend = false
    Object.assign(s, {
      wasLoading: isLoadingOlder,
      firstId: firstTimelineId,
      lastId: lastTimelineId,
      height: el.scrollHeight,
      top: el.scrollTop,
      nearBottom: el.scrollHeight - el.scrollTop - el.clientHeight <= 64,
    })
  }, [firstTimelineId, isLoadingOlder, lastTimelineId, taskId, timelineLength])

  const captureAnchor = useCallback(() => {
    const el = viewportRef.current
    if (el) {
      Object.assign(stateRef.current, {
        height: el.scrollHeight,
        top: el.scrollTop,
        pendingPrepend: true,
      })
    }
  }, [])

  const onScroll = useCallback(() => {
    const el = viewportRef.current
    if (!el) return
    Object.assign(stateRef.current, {
      height: el.scrollHeight,
      top: el.scrollTop,
      nearBottom: el.scrollHeight - el.scrollTop - el.clientHeight <= 64,
    })
    if (hasMoreOlder && !isLoadingOlder && onLoadOlder && el.scrollTop <= 48) {
      stateRef.current.pendingPrepend = true
      onLoadOlder()
    }
  }, [hasMoreOlder, isLoadingOlder, onLoadOlder])

  const scrollToBottom = useCallback(() => {
    if (rafRef.current !== null) cancelAnimationFrame(rafRef.current)
    rafRef.current = requestAnimationFrame(() => {
      rafRef.current = null
      if (viewportRef.current) viewportRef.current.scrollTop = viewportRef.current.scrollHeight
    })
  }, [])

  const handleImageLoad = useCallback(() => {
    if (viewportRef.current && stateRef.current.nearBottom) {
      viewportRef.current.scrollTop = viewportRef.current.scrollHeight
    }
  }, [])

  return { viewportRef, captureAnchor, onScroll, scrollToBottom, handleImageLoad }
}
