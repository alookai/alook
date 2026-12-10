"use client"

import { useCallback, useMemo, useState } from "react"
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query"
import {
  evaluateChannelCapability,
  type ChannelPostingPolicy,
  type CommunityRole,
} from "@alook/shared"
import { apiFetch, toastApiError } from "@/lib/api/client"
import { communityKeys } from "@/lib/query-keys"
import type { Member } from "@/lib/community/models/people"

export type ReadOnlyPostersConfig = {
  allowedUserIds: ReadonlySet<string>
  canManage: boolean
  pendingUserIds?: ReadonlySet<string>
  onTogglePoster?: (member: Member, allow: boolean) => void
}

type ChannelPoster = {
  userId: string
  name: string
  discriminator: string
  avatar: string
  avatarVersion: number
  role: CommunityRole
  kind: "human" | "bot"
  addedBy: string | null
  addedAt: string | null
}

type ChannelPostersResponse = {
  channelId: string
  postingPolicy: ChannelPostingPolicy
  posters: ChannelPoster[]
}

const EMPTY_POSTER_IDS: ReadonlySet<string> = new Set()

function useChannelPosters(channelId: string | null, enabled: boolean) {
  const query = useQuery<ChannelPostersResponse>({
    queryKey: communityKeys.channelPosters(channelId ?? "__none__"),
    enabled: Boolean(channelId) && enabled,
    queryFn: ({ signal }) =>
      apiFetch<ChannelPostersResponse>(`/api/community/channels/${channelId}/posters`, { signal }),
    staleTime: 30_000,
  })

  const posters = query.data?.posters
  const posterIds = useMemo<ReadonlySet<string>>(() => {
    if (!posters || posters.length === 0) return EMPTY_POSTER_IDS
    return new Set(posters.map((poster) => poster.userId))
  }, [posters])

  return {
    ...query,
    posters: posters ?? [],
    posterIds,
  }
}

function useAddChannelPoster(channelId: string | null) {
  const queryClient = useQueryClient()
  return useMutation({
    mutationFn: async (input: {
      userId: string
      member?: {
        name: string
        discriminator: string
        avatar: string
        avatarVersion?: number
        role: CommunityRole
        kind?: "human" | "bot"
      }
    }) => {
      if (!channelId) throw new Error("missing channel id")
      return apiFetch<{ ok: true; channelId: string; userId: string }>(
        `/api/community/channels/${channelId}/posters`,
        {
          method: "POST",
          body: JSON.stringify({ userId: input.userId }),
        },
      )
    },
    onMutate: async (input) => {
      if (!channelId) return { previous: undefined }
      const key = communityKeys.channelPosters(channelId)
      await queryClient.cancelQueries({ queryKey: key, exact: true })
      const previous = queryClient.getQueryData<ChannelPostersResponse>(key)
      if (previous && !previous.posters.some((poster) => poster.userId === input.userId)) {
        const optimistic: ChannelPoster = {
          userId: input.userId,
          name: input.member?.name ?? input.userId,
          discriminator: input.member?.discriminator ?? "0000",
          avatar: input.member?.avatar ?? "",
          avatarVersion: input.member?.avatarVersion ?? 0,
          role: input.member?.role ?? "member",
          kind: input.member?.kind ?? "human",
          addedBy: null,
          addedAt: new Date().toISOString(),
        }
        queryClient.setQueryData<ChannelPostersResponse>(key, {
          ...previous,
          posters: [...previous.posters, optimistic],
        })
      }
      return { previous }
    },
    onError: (_err, _input, context) => {
      if (channelId && context?.previous) {
        queryClient.setQueryData(communityKeys.channelPosters(channelId), context.previous)
      }
    },
    onSettled: () => {
      if (!channelId) return
      void queryClient.invalidateQueries({
        queryKey: communityKeys.channelPosters(channelId),
        exact: true,
      })
    },
  })
}

function useRemoveChannelPoster(channelId: string | null) {
  const queryClient = useQueryClient()
  return useMutation({
    mutationFn: async (userId: string) => {
      if (!channelId) throw new Error("missing channel id")
      return apiFetch<{ ok: true; channelId: string; userId: string }>(
        `/api/community/channels/${channelId}/posters/${encodeURIComponent(userId)}`,
        { method: "DELETE" },
      )
    },
    onMutate: async (userId) => {
      if (!channelId) return { previous: undefined }
      const key = communityKeys.channelPosters(channelId)
      await queryClient.cancelQueries({ queryKey: key, exact: true })
      const previous = queryClient.getQueryData<ChannelPostersResponse>(key)
      if (previous) {
        queryClient.setQueryData<ChannelPostersResponse>(key, {
          ...previous,
          posters: previous.posters.filter((poster) => poster.userId !== userId),
        })
      }
      return { previous }
    },
    onError: (_err, _userId, context) => {
      if (channelId && context?.previous) {
        queryClient.setQueryData(communityKeys.channelPosters(channelId), context.previous)
      }
    },
    onSettled: () => {
      if (!channelId) return
      void queryClient.invalidateQueries({
        queryKey: communityKeys.channelPosters(channelId),
        exact: true,
      })
    },
  })
}

export function useReadOnlyChannelPosters({
  anchorChannelId,
  postingPolicy,
  isChildChannel,
  isPrivate,
  viewerUserId,
  viewerRole,
  enabled,
}: {
  anchorChannelId: string | null
  postingPolicy: ChannelPostingPolicy
  isChildChannel: boolean
  isPrivate: boolean
  viewerUserId: string
  viewerRole: CommunityRole | undefined
  enabled: boolean
}) {
  const isReadOnlyChannel = postingPolicy === "admins_only"
  const channelPosters = useChannelPosters(anchorChannelId, isReadOnlyChannel && enabled)
  const addChannelPosterMut = useAddChannelPoster(anchorChannelId)
  const removeChannelPosterMut = useRemoveChannelPoster(anchorChannelId)
  const [pendingPosterUserIds, setPendingPosterUserIds] = useState<ReadonlySet<string>>(() => new Set())

  const isAllowedPoster = isReadOnlyChannel && channelPosters.posterIds.has(viewerUserId)
  const canPost = viewerRole === undefined
    ? true
    : evaluateChannelCapability(
        { userId: viewerUserId, role: viewerRole },
        isChildChannel ? "channel.reply_thread" : "channel.post",
        {
          isPrivate,
          isCreator: false,
          isChannelMember: true,
          postingPolicy,
          isAllowedPoster,
        },
      )
  const canManagePosters = isReadOnlyChannel
    && viewerRole !== undefined
    && evaluateChannelCapability(
      { userId: viewerUserId, role: viewerRole },
      "channel.manage_posting_policy",
      {
        isPrivate,
        isCreator: false,
        isChannelMember: true,
        postingPolicy,
      },
    )

  const handleTogglePoster = useCallback((member: Member, allow: boolean) => {
    setPendingPosterUserIds((current) => {
      const next = new Set(current)
      next.add(member.userId)
      return next
    })
    const clearPending = () => {
      setPendingPosterUserIds((current) => {
        if (!current.has(member.userId)) return current
        const next = new Set(current)
        next.delete(member.userId)
        return next
      })
    }
    if (allow) {
      addChannelPosterMut.mutate(
        {
          userId: member.userId,
          member: {
            name: member.name,
            discriminator: member.discriminator,
            avatar: member.avatar,
            avatarVersion: member.avatarVersion,
            role: member.role,
            kind: member.kind,
          },
        },
        {
          onError: (error) => toastApiError(error, "Failed to update posting permission"),
          onSettled: clearPending,
        },
      )
    } else {
      removeChannelPosterMut.mutate(member.userId, {
        onError: (error) => toastApiError(error, "Failed to update posting permission"),
        onSettled: clearPending,
      })
    }
  }, [addChannelPosterMut, removeChannelPosterMut])

  const readOnlyPosters = useMemo<ReadOnlyPostersConfig | undefined>(() => {
    if (!isReadOnlyChannel) return undefined
    return {
      allowedUserIds: channelPosters.posterIds,
      canManage: canManagePosters,
      pendingUserIds: pendingPosterUserIds,
      onTogglePoster: canManagePosters ? handleTogglePoster : undefined,
    }
  }, [canManagePosters, channelPosters.posterIds, handleTogglePoster, isReadOnlyChannel, pendingPosterUserIds])

  return {
    isReadOnlyChannel,
    canPost,
    canManagePosters,
    allowedPosterCount: channelPosters.posters.length,
    readOnlyPosters,
  }
}
