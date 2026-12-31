"use client"

import { useCallback, useEffect, useLayoutEffect, useMemo, useRef } from "react"
import { useInfiniteQuery, useQueryClient, type InfiniteData } from "@tanstack/react-query"
import { useVirtualizer, type VirtualItem, type Virtualizer } from "@tanstack/react-virtual"
import type {
  BotTaskDetailResponse,
  BotTaskEvent,
  TaskDetailMsg,
} from "@/lib/community/models/bot-task"
import {
  cancelBotTaskDetailRefresh,
  fetchBotTaskDetailPage,
  isBotTaskDetailNotFoundError,
  isBotTaskDetailQueryNotFound,
  scheduleBotTaskDetailNewestRefresh,
} from "@/lib/community/ws/bot-task-detail-refresh"
import { communityKeys } from "@/lib/query-keys"
import {
  COMMUNITY_VIRTUALIZER_REACT_OPTIONS,
  measureCommunityVirtualizerElementFromResizeObserver,
  observeCommunityVirtualizerRectFromResizeObserver,
  scrollCommunityVirtualizerElement,
} from "./virtualizer-react-options"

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
    // Avoid serial multi-page refetch across all historical pages when reopening a
    // multi-page task, and never re-poll a terminal 404 task on remount.
    refetchOnMount: (query) =>
      isBotTaskDetailQueryNotFound(query)
        ? false
        : (query.state.data?.pages.length ?? 0) <= 1
          ? "always"
          : false,
    refetchOnWindowFocus: false,
    retry: (failureCount, err) => {
      if (isBotTaskDetailNotFoundError(err)) return false
      const defaultRetry = queryClient.getDefaultOptions().queries?.retry
      return defaultRetry === false ? false : failureCount < (typeof defaultRetry === "number" ? defaultRetry : 1)
    },
  })

  useEffect(() => {
    if (!messageId) return undefined
    const cachedData = queryClient.getQueryData<InfiniteData<BotTaskDetailResponse, string | null>>(queryKey)
    if (cachedData && cachedData.pages.length > 1) {
      scheduleBotTaskDetailNewestRefresh(queryClient, messageId, { delayMs: 0 })
    }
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
    error: query.error,
    hasMoreOlder: Boolean(merged?.hasMoreOlder),
    isLoadingOlder: isFetchingNextPage,
    loadOlder,
  }
}

const TASK_TIMELINE_INITIAL_RECT = { width: 420, height: 640 } as const
const TASK_TIMELINE_OVERSCAN = 6

type TaskTimelineEntry = {
  id: string
  kind: "message" | "event"
  event?: { note?: string | null }
}

export function useTaskTimelineVirtualizer<T extends TaskTimelineEntry>({
  taskId,
  timeline,
  hasMoreOlder,
  isLoadingOlder,
  onLoadOlder,
}: {
  taskId: string
  timeline: readonly T[]
  hasMoreOlder: boolean
  isLoadingOlder: boolean
  onLoadOlder?: () => void
}) {
  const viewportRef = useRef<HTMLDivElement>(null)
  const rafRef = useRef<number | null>(null)
  const stateRef = useRef({
    taskId: "",
    placed: false,
    firstId: null as string | null,
    lastId: null as string | null,
    height: 0,
    top: 0,
    nearBottom: true,
    pendingPrepend: false,
    wasLoading: false,
  })
  const firstTimelineId = timeline[0]?.id ?? null
  const lastTimelineId = timeline[timeline.length - 1]?.id ?? null
  const timelineLength = timeline.length

  const getScrollElement = useCallback(() => viewportRef.current, [])
  const getItemKey = useCallback((index: number) => timeline[index]?.id ?? index, [timeline])
  const estimateSize = useCallback(
    (index: number) => {
      const item = timeline[index]
      if (!item) return 72
      if (item.kind === "message") return 96
      return item.event?.note?.trim() ? 84 : 44
    },
    [timeline],
  )
  const initialOffset = useCallback(() => {
    let total = 0
    for (let i = 0; i < timelineLength; i += 1) total += estimateSize(i)
    return Math.max(0, total - TASK_TIMELINE_INITIAL_RECT.height)
  }, [estimateSize, timelineLength])
  const shouldAdjustItemSizeChange = useCallback(
    (item: VirtualItem, _delta: number, instance?: Virtualizer<HTMLDivElement, Element>) =>
      item.start < (instance?.scrollOffset ?? 0),
    [],
  )
  const measureElement = useCallback(
    (
      element: Element,
      entry: ResizeObserverEntry | undefined,
      instance: Virtualizer<HTMLDivElement, Element>,
    ) => {
      if (instance.shouldAdjustScrollPositionOnItemSizeChange !== shouldAdjustItemSizeChange) {
        instance.shouldAdjustScrollPositionOnItemSizeChange = shouldAdjustItemSizeChange
      }
      return measureCommunityVirtualizerElementFromResizeObserver(element, entry, instance)
    },
    [shouldAdjustItemSizeChange],
  )
  // eslint-disable-next-line react-hooks/incompatible-library -- supported TanStack Virtual imperative adapter
  const virtualizer = useVirtualizer<HTMLDivElement, Element>({
    ...COMMUNITY_VIRTUALIZER_REACT_OPTIONS,
    count: timelineLength,
    getScrollElement,
    getItemKey,
    estimateSize,
    initialOffset,
    initialRect: TASK_TIMELINE_INITIAL_RECT,
    overscan: TASK_TIMELINE_OVERSCAN,
    measureElement,
    observeElementRect: observeCommunityVirtualizerRectFromResizeObserver,
    scrollToFn: scrollCommunityVirtualizerElement,
  })
  const scrollTimelineToEnd = useCallback(() => {
    if (timelineLength > 0) virtualizer.scrollToIndex(timelineLength - 1, { align: "end" })
    if (viewportRef.current) viewportRef.current.scrollTop = viewportRef.current.scrollHeight
  }, [timelineLength, virtualizer])

  useEffect(() => () => {
    if (rafRef.current !== null) cancelAnimationFrame(rafRef.current)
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
      scrollTimelineToEnd()
      s.placed = true
    } else if (s.placed && s.pendingPrepend && firstTimelineId && s.firstId && firstTimelineId !== s.firstId) {
      const delta = el.scrollHeight - s.height
      if (delta > 0) el.scrollTop = s.top + delta
      s.pendingPrepend = false
    } else if (s.placed && lastTimelineId && s.lastId && lastTimelineId !== s.lastId && s.nearBottom) {
      scrollTimelineToEnd()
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
  }, [firstTimelineId, isLoadingOlder, lastTimelineId, scrollTimelineToEnd, taskId, timelineLength])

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
      scrollTimelineToEnd()
    })
  }, [scrollTimelineToEnd])

  const handleImageLoad = useCallback(() => {
    if (viewportRef.current && stateRef.current.nearBottom) scrollTimelineToEnd()
  }, [scrollTimelineToEnd])

  return { viewportRef, captureAnchor, onScroll, scrollToBottom, handleImageLoad, virtualizer }
}
