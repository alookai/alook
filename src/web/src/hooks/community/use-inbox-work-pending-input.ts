"use client"

import { useContext, useEffect, useState } from "react"
import { QueryClientContext } from "@tanstack/react-query"
import type { WorkLiveTurnSnapshot, WorkPendingInput, WorkThreadSummary } from "@alook/shared"
import { apiFetch } from "@/lib/api/client"
import { useOptionalCommunityDbRegistry } from "@/lib/community-db/projections"
import type { UnreadWorkThread } from "@/lib/community/models/inbox"
import type { WorkThreadsListData } from "@/lib/community/ws/work-events"
import { communityKeys } from "@/lib/query-keys"
import { hydrateWorkLiveTurn, useWorkLiveTurnPendingInput } from "@/stores/community/work-stream"

type LiveHydrationResult = {
  channelId: string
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
  const cachedThreadPendingInput = queryClient
    ?.getQueryData<WorkThreadsListData>(communityKeys.workThreads())
    ?.threads.find((thread) => thread.channelId === workThread.channelId)
    ?.pendingInput ?? null

  const existing = workThread.hydratedPendingInput ?? livePendingInput ?? cachedThreadPendingInput ?? null

  const [result, setResult] = useState<LiveHydrationResult | null>(null)

  const shouldFetch = Boolean(
    active
    && workThread.needsInput
    && !existing
    && queryClient
    && registry,
  )

  useEffect(() => {
    if (!shouldFetch || !queryClient) return
    let cancelled = false
    const channelId = workThread.channelId
    void queryClient
      .query<{ thread?: WorkThreadSummary; live: WorkLiveTurnSnapshot | null }>({
        queryKey: [...communityKeys.workThreads(), "inbox-live", channelId],
        queryFn: ({ signal }) =>
          apiFetch<{ thread?: WorkThreadSummary; live: WorkLiveTurnSnapshot | null }>(
            `/api/work/threads/${encodeURIComponent(channelId)}/live`,
            { signal },
          ),
        staleTime: 10_000,
      })
      .then((response) => {
        if (cancelled) return
        if (response.live) {
          hydrateWorkLiveTurn(channelId, response.live)
        }
        const resolved = response.live?.pendingInput ?? response.thread?.pendingInput ?? null
        setResult({ channelId, status: "ready", pendingInput: resolved })
      })
      .catch(() => {
        if (cancelled) return
        setResult({ channelId, status: "error", pendingInput: null })
      })
    return () => {
      cancelled = true
    }
  }, [queryClient, shouldFetch, workThread.channelId])

  if (existing) {
    return { pendingInput: existing, loading: false }
  }
  const hasChannelResult = result?.channelId === workThread.channelId
  return {
    pendingInput: hasChannelResult ? result.pendingInput : null,
    loading: shouldFetch && !hasChannelResult,
  }
}
