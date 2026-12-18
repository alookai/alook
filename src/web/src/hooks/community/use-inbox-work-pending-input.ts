"use client"

import { useContext, useEffect, useState } from "react"
import { QueryClientContext } from "@tanstack/react-query"
import type { WorkLiveTurnSnapshot, WorkPendingInput, WorkThreadSummary } from "@alook/shared"
import { apiFetch } from "@/lib/api/client"
import { useOptionalCommunityDbRegistry } from "@/lib/community-db/projections"
import type { UnreadWorkThread } from "@/lib/community/models/inbox"
import type { WorkThreadsListData } from "@/lib/community/ws/work-events"
import { communityKeys } from "@/lib/query-keys"
import {
  hydrateWorkLiveTurn,
  isWorkPendingInputResponded,
  useWorkLiveTurnPendingInput,
  useWorkRespondedInputIds,
} from "@/stores/community/work-stream"

type LiveHydrationResult = {
  channelId: string
  requestKey: string
  status: "ready" | "error"
  pendingInput: WorkPendingInput | null
}

export function useInboxWorkPendingInput(
  workThread: UnreadWorkThread,
  active: boolean,
): { pendingInput: WorkPendingInput | null; loading: boolean } {
  const queryClient = useContext(QueryClientContext)
  const registry = useOptionalCommunityDbRegistry()
  const livePendingInput = useWorkLiveTurnPendingInput(workThread.channelId)
  const respondedInputIds = useWorkRespondedInputIds(workThread.channelId)
  const cachedThreadPendingInput = queryClient
    ?.getQueryData<WorkThreadsListData>(communityKeys.workThreads())
    ?.threads.find((thread) => thread.channelId === workThread.channelId)
    ?.pendingInput ?? null

  const requestKey = `${workThread.pendingInput?.requestId ?? ""}:${workThread.pendingInput?.turnId ?? ""}`
  const liveQueryKey = [...communityKeys.workThreads(), "inbox-live", workThread.channelId, requestKey] as const
  const cachedLiveResponse = queryClient?.getQueryData<{ thread?: WorkThreadSummary; live: WorkLiveTurnSnapshot | null }>(liveQueryKey)
  const cachedLivePendingInput = cachedLiveResponse?.live?.pendingInput ?? cachedLiveResponse?.thread?.pendingInput ?? null

  const isResponded = (requestId: string | null | undefined): boolean =>
    Boolean(requestId && respondedInputIds.includes(requestId))

  const rawExisting = workThread.hydratedPendingInput
    ?? (livePendingInput && !isResponded(livePendingInput.requestId) ? livePendingInput : null)
    ?? (cachedThreadPendingInput && !isResponded(cachedThreadPendingInput.requestId) ? cachedThreadPendingInput : null)
    ?? (cachedLivePendingInput && !isResponded(cachedLivePendingInput.requestId) ? cachedLivePendingInput : null)
    ?? null

  const [prevChannelId, setPrevChannelId] = useState(workThread.channelId)
  const [prevNeedsInput, setPrevNeedsInput] = useState(workThread.needsInput)
  const [result, setResult] = useState<LiveHydrationResult | null>(null)
  if (prevChannelId !== workThread.channelId || prevNeedsInput !== workThread.needsInput) {
    setPrevChannelId(workThread.channelId)
    setPrevNeedsInput(workThread.needsInput)
    if (!workThread.needsInput || prevChannelId !== workThread.channelId) {
      setResult(null)
    }
  }

  const hasCurrentResult = Boolean(
    workThread.needsInput
    && result?.channelId === workThread.channelId
    && result.requestKey === requestKey,
  )
  const slimResponded = isResponded(workThread.pendingInput?.requestId)

  const shouldFetch = Boolean(
    active
    && workThread.needsInput
    && !rawExisting
    && !hasCurrentResult
    && !slimResponded
    && queryClient
    && registry,
  )

  useEffect(() => {
    if (!shouldFetch || !queryClient) return
    let cancelled = false
    const channelId = workThread.channelId
    const fetchKey = requestKey
    void queryClient
      .query<{ thread?: WorkThreadSummary; live: WorkLiveTurnSnapshot | null }>({
        queryKey: [...communityKeys.workThreads(), "inbox-live", channelId, fetchKey],
        queryFn: ({ signal }) =>
          apiFetch<{ thread?: WorkThreadSummary; live: WorkLiveTurnSnapshot | null }>(
            `/api/work/threads/${encodeURIComponent(channelId)}/live`,
            { signal },
          ),
        staleTime: 15_000,
        gcTime: 60_000,
      })
      .then((response) => {
        if (cancelled) return
        if (response.live) {
          hydrateWorkLiveTurn(channelId, response.live)
        }
        const rawResolved = response.live?.pendingInput ?? response.thread?.pendingInput ?? null
        const resolved = rawResolved && isWorkPendingInputResponded(channelId, rawResolved.requestId)
          ? null
          : rawResolved
        setResult({ channelId, requestKey: fetchKey, status: "ready", pendingInput: resolved })
      })
      .catch(() => {
        if (cancelled) return
        setResult({ channelId, requestKey: fetchKey, status: "error", pendingInput: null })
      })
    return () => {
      cancelled = true
    }
  }, [queryClient, requestKey, shouldFetch, workThread.channelId])

  if (rawExisting) {
    return { pendingInput: rawExisting, loading: false }
  }
  const resolvedPendingInput = hasCurrentResult && result?.pendingInput && !isResponded(result.pendingInput.requestId)
    ? result.pendingInput
    : null
  return {
    pendingInput: resolvedPendingInput,
    loading: shouldFetch && !hasCurrentResult,
  }
}
