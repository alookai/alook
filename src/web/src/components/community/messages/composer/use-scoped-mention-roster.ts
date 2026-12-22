"use client"

import { useCallback, useMemo } from "react"
import {
  toChannelMentionCandidateSource,
  type MentionCandidateSource,
} from "@/components/community/messages/composer/composer-types"
import { useChannelMembers } from "@/hooks/community/use-channel-members"
import { useServerMembers } from "@/hooks/community/use-server-members"
import { useServer } from "@/hooks/community/use-servers"
import type { Member } from "@/lib/community/models/people"

const EMPTY_MEMBERS: Member[] = []

type ScopedMentionRosterOptions = {
  enabled: boolean
  channelId?: string | null
  parentChannelId?: string | null
  serverId?: string | null
  channelType?: string | null
  isPrivateChannel?: boolean | null
  viewerUserId?: string | null
  membersOverride?: Member[]
}

/**
 * Shared fail-closed @mention roster hook for composers rendered outside a full channel view
 * (InboxReplyComposer, TaskDetailSheet). Never falls back to `isPrivate = false` on category cache miss.
 */
export function useScopedMentionRoster({
  enabled,
  channelId,
  parentChannelId,
  serverId,
  channelType,
  isPrivateChannel = null,
  viewerUserId,
  membersOverride,
}: ScopedMentionRosterOptions) {
  const resolveMembers = enabled && channelType !== "dm" && membersOverride === undefined
  const isGroupDm =
    channelType === "group_dm"
    || (!serverId && channelType === "thread" && Boolean(parentChannelId))
  const accessChannelId = parentChannelId ?? channelId ?? ""
  const needsServerPrivacy = resolveMembers && Boolean(serverId) && !isGroupDm && isPrivateChannel === null
  const serverQuery = useServer(needsServerPrivacy ? (serverId ?? null) : null)

  const resolvedPrivateChannel = useMemo<boolean | null>(() => {
    if (isPrivateChannel !== null) return isPrivateChannel
    if (!serverQuery.server) return null
    const category = serverQuery.server.categories.find((c) =>
      c.channels.some((ch) => ch.id === accessChannelId),
    )
    return category ? Boolean(category.private) : null
  }, [accessChannelId, isPrivateChannel, serverQuery.server])

  const waitingForServerPrivacy = needsServerPrivacy && resolvedPrivateChannel === null
  const useServerRoster = resolveMembers && Boolean(serverId) && !isGroupDm && resolvedPrivateChannel === false
  const useChannelRoster =
    resolveMembers
    && Boolean(accessChannelId)
    && (isGroupDm || Boolean(serverId && resolvedPrivateChannel === true))

  const serverMembers = useServerMembers(useServerRoster ? (serverId ?? null) : null)
  const channelMembers = useChannelMembers(
    accessChannelId,
    useChannelRoster,
    isGroupDm ? null : (serverId ?? undefined),
    "access",
  )

  const { refetch: refetchServer } = serverQuery
  const { refetch: refetchChannel } = channelMembers
  const retryServer = useCallback(() => {
    void refetchServer({ cancelRefetch: false })
  }, [refetchServer])
  const retryChannel = useCallback(() => {
    void refetchChannel({ cancelRefetch: false })
  }, [refetchChannel])

  const members = useMemo<Member[]>(() => {
    if (membersOverride !== undefined) return membersOverride
    if (useChannelRoster) {
      return channelMembers.members
        .filter((m) => m.userId !== viewerUserId)
        .map((m) => ({ ...m, role: m.role ?? "member" }))
    }
    if (useServerRoster) {
      return viewerUserId
        ? serverMembers.members.filter((m) => m.userId !== viewerUserId)
        : serverMembers.members
    }
    return EMPTY_MEMBERS
  }, [
    channelMembers.members,
    membersOverride,
    serverMembers.members,
    useChannelRoster,
    useServerRoster,
    viewerUserId,
  ])

  const mentionCandidates = useMemo<MentionCandidateSource | undefined>(() => {
    if (membersOverride !== undefined || !resolveMembers) return undefined
    if (waitingForServerPrivacy) {
      return serverQuery.isFetching || (!serverQuery.isError && !serverQuery.server)
        ? { loading: true, failed: false }
        : { loading: false, failed: true, retry: retryServer }
    }
    if (useChannelRoster) {
      return toChannelMentionCandidateSource(
        {
          loading: channelMembers.loading,
          failed: channelMembers.failed,
          hasMore: channelMembers.hasMore,
          loadingMore: channelMembers.loadingMore,
          loadMore: channelMembers.loadMore,
          searchQuery: channelMembers.searchQuery,
          isSearching: channelMembers.isSearching,
          searchMembers: channelMembers.searchMembers,
        },
        retryChannel,
      )
    }
    if (useServerRoster) {
      return {
        loading: serverMembers.loading,
        loadingMore: serverMembers.loadingMore,
        hasMore: serverMembers.hasMore,
        failed: serverMembers.failed,
        searchQuery: serverMembers.searchQuery,
        searchStatus: serverMembers.searchStatus,
        loadMore: serverMembers.loadMore,
        retry: serverMembers.refresh,
        search: serverMembers.searchMembers,
      }
    }
    return undefined
  }, [
    channelMembers.failed,
    channelMembers.hasMore,
    channelMembers.isSearching,
    channelMembers.loadMore,
    channelMembers.loading,
    channelMembers.loadingMore,
    channelMembers.searchMembers,
    channelMembers.searchQuery,
    membersOverride,
    resolveMembers,
    retryChannel,
    retryServer,
    serverMembers.failed,
    serverMembers.hasMore,
    serverMembers.loadMore,
    serverMembers.loading,
    serverMembers.loadingMore,
    serverMembers.refresh,
    serverMembers.searchMembers,
    serverMembers.searchQuery,
    serverMembers.searchStatus,
    serverQuery.isError,
    serverQuery.isFetching,
    serverQuery.server,
    useChannelRoster,
    useServerRoster,
    waitingForServerPrivacy,
  ])

  return { members, mentionCandidates }
}
