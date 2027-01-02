"use client"
import { useCallback, useMemo, useState, useSyncExternalStore } from "react"
import type { CommunityResourceBundle } from "@alook/shared"
import { communityRequestOptions } from "@/lib/community/account-cache-lifecycle"
import { shouldRefetchCommunityQueryOnReconnect } from "@/lib/community/navigation/conversation-read"
import { resolveCommunityModulePlan } from "@/lib/community/navigation/community-route"
import {
  getRecentCommunityRoutes,
  recentCommunityRoutesKey,
} from "@/lib/community/navigation/last-community-route"
import {
  readNavigationMemory,
  subscribeNavigationMemory,
} from "@/lib/community/navigation/navigation-memory"
import {
  orderChannelRefCandidatesByRecency,
  toChannelRefCandidate,
} from "@/lib/community/messages/composer-candidate-helpers"

import {
  type QueryFunctionContext,
  useQuery,
  QueryObserver,
  useQueryClient,
} from "@tanstack/react-query"
import type { ApiRequestOptions } from "@/lib/api/client"
import { webSdk } from "@/lib/alook-sdk"
import { communityKeys } from "@/lib/query-keys"
import type { ChannelRefDirectory } from "@/lib/community/messages/channel-ref"
import {
  useChannelRefDirectoryProjection,
  useOptionalCommunityDbRegistry,
} from "@/lib/community-db/projections"
import {
  captureCommunityLiveSnapshotToken,
  publishCommunityChannelDirectory,
} from "@/lib/community-db/sync"

const EMPTY_DIRECTORY = Object.freeze([]) as unknown as ChannelRefDirectory

function emptySnapshot(): string | null {
  return null
}

export const channelRefDirectoryQueryFn = async (options: ApiRequestOptions): Promise<{ directory: ChannelRefDirectory; resources: CommunityResourceBundle }> => {
  return webSdk.me.getChannelDirectory<{ directory: ChannelRefDirectory; resources: CommunityResourceBundle }>(options)
}

export function useChannelRefDirectory(enabled = true): {
  directory: ChannelRefDirectory
  isResolved: boolean
  isLoading: boolean
  isError: boolean
  isFetching: boolean
  refetch: ReturnType<typeof useQuery<string[]>>["refetch"]
} {
  const queryClient = useQueryClient()
  const dbDirectory = useChannelRefDirectoryProjection()
  const queryFn = async ({ signal }: QueryFunctionContext): Promise<string[]> => {
    const observer = new QueryObserver<string[]>(queryClient, { queryKey: communityKeys.channelRefDirectory(), queryFn, enabled: false })
    const release = observer.subscribe(() => {
      if (queryClient.getQueryState(communityKeys.channelRefDirectory())?.fetchStatus === "idle") {
        signal.removeEventListener("abort", release)
        release()
      }
    })
    signal.addEventListener("abort", release, { once: true })
    const token = captureCommunityLiveSnapshotToken(queryClient)
    const { directory, resources } = await channelRefDirectoryQueryFn(communityRequestOptions(queryClient, token, signal))
    await publishCommunityChannelDirectory(queryClient, {
      directory, resources,
      proof: { token, signal },
    })
    return directory.map((server) => server.id)
  }
  const query = useQuery<string[]>({
    queryKey: communityKeys.channelRefDirectory(),
    queryFn,
    enabled,
    staleTime: Infinity,
    refetchOnReconnect: shouldRefetchCommunityQueryOnReconnect,
    retry: false,
  })
  const directory = dbDirectory ?? EMPTY_DIRECTORY
  const hasCanonicalChannels = dbDirectory?.some((server) => server.channels.length > 0) ?? false
  const isResolved = hasCanonicalChannels || (query.isSuccess && !query.isFetching)
  return {
    directory: isResolved ? directory : EMPTY_DIRECTORY,
    isResolved,
    // Enabling the query and React Query publishing `isFetching` are separate
    // renders. Keep the unresolved surface pending across that handoff instead
    // of briefly exposing a false empty state.
    isLoading: enabled && !isResolved && !query.isError,
    isError: enabled && !isResolved && query.isError,
    isFetching: query.isFetching,
    refetch: query.refetch,
  }
}

export function useCrossServerChannelRefCandidates() {
  const [enabled, setEnabled] = useState(false)
  const { directory, isResolved, isLoading, isError, isFetching, refetch } = useChannelRefDirectory(enabled)
  const registry = useOptionalCommunityDbRegistry()
  const accountId = registry?.accountId ?? ""
  const recentRoutesRaw = useSyncExternalStore(
    subscribeNavigationMemory,
    () => (accountId ? readNavigationMemory(recentCommunityRoutesKey(accountId)) : null),
    emptySnapshot,
  )
  const rawCandidates = useMemo(
    () => directory.flatMap((server) => server.channels.map((ch) => toChannelRefCandidate(server, ch))),
    [directory],
  )
  const channelRefCandidates = useMemo(() => {
    void recentRoutesRaw
    if (!accountId || rawCandidates.length <= 1) return rawCandidates
    const routes = getRecentCommunityRoutes(accountId)
    if (routes.length === 0) return rawCandidates
    const recentChannelIds: string[] = []
    const seenChannelIds = new Set<string>()
    const recentServerIds: string[] = []
    const seenServerIds = new Set<string>()
    const addChannelId = (id: string | null | undefined) => {
      if (!id || seenChannelIds.has(id)) return
      seenChannelIds.add(id)
      recentChannelIds.push(id)
    }
    for (const href of routes) {
      const plan = resolveCommunityModulePlan(href)
      if (plan.main.kind !== "server-conversation") continue
      if (!seenServerIds.has(plan.main.serverId)) {
        seenServerIds.add(plan.main.serverId)
        recentServerIds.push(plan.main.serverId)
      }
      addChannelId(plan.main.leafId)
      addChannelId(registry?.collections?.channels?.get?.(plan.main.leafId)?.parentChannelId)
    }
    return orderChannelRefCandidatesByRecency(rawCandidates, recentChannelIds, recentServerIds)
  }, [accountId, rawCandidates, recentRoutesRaw, registry])
  const retry = useCallback(() => {
    void refetch({ cancelRefetch: false })
  }, [refetch])
  const channelRefCandidateSource = useMemo(
    () => ({ loading: !isResolved && (!enabled || isLoading || isFetching), failed: isError && !isFetching, retry }),
    [enabled, isError, isFetching, isLoading, isResolved, retry],
  )
  const onChannelRefIntent = useCallback(() => {
    if (!enabled) {
      setEnabled(true)
      return
    }
    if (isError) void refetch()
  }, [enabled, isError, refetch])
  return { channelRefCandidates, channelRefCandidateSource, onChannelRefIntent }
}
