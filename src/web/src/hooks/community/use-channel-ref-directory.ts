"use client"
import { useCallback, useMemo, useState } from "react"
import type { CommunityResourceBundle } from "@alook/shared"
import { communityRequestOptions } from "@/lib/community/account-cache-lifecycle"
import { shouldRefetchCommunityQueryOnReconnect } from "@/lib/community/navigation/conversation-read"
import { toChannelRefCandidate } from "@/lib/community/messages/channel-ref-extension"

import {
  type QueryFunctionContext,
  useQuery,
  QueryObserver,
  useQueryClient,
} from "@tanstack/react-query"
import { apiFetch, type ApiRequestOptions } from "@/lib/api/client"
import { communityKeys } from "@/lib/query-keys"
import type { ChannelRefDirectory } from "@/lib/community/messages/channel-ref"
import {
  useChannelRefDirectoryProjection,
} from "@/lib/community-db/projections"
import {
  captureCommunityLiveSnapshotToken,
  publishCommunityChannelDirectory,
} from "@/lib/community-db/sync"

const EMPTY_DIRECTORY = Object.freeze([]) as unknown as ChannelRefDirectory

export const channelRefDirectoryQueryFn = async (options: ApiRequestOptions): Promise<{ directory: ChannelRefDirectory; resources: CommunityResourceBundle }> => {
  const data = await apiFetch<{ directory: ChannelRefDirectory; resources: CommunityResourceBundle }>(
    "/api/community/users/me/channel-directory", options,
  )
  return data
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
  const channelRefCandidates = useMemo(
    () => directory.flatMap((server) => server.channels.map((ch) => toChannelRefCandidate(server, ch))),
    [directory],
  )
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
