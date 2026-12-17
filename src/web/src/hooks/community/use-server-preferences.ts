"use client"

import { useMutation, useQuery, useQueryClient, type QueryClient } from "@tanstack/react-query"
import { apiFetch } from "@/lib/api/client"
import { communityKeys } from "@/lib/query-keys"
import { invalidateChannelAddableMembersForServer } from "./use-channel-members"
import { useCommunityMutationOrigin } from "./community-origin"

type UnattendedPrivateChannel = {
  channelId: string
  channelName: string
  bots: Array<{ id: string; name: string }>
}

export type ServerMyPreferences = {
  serverId: string
  allowBotInPrivateWithoutOwner: boolean
  hideMyBots: boolean
  unattendedPrivateChannels: UnattendedPrivateChannel[]
  memberOwnedBotIds?: string[]
}

export type UpdateServerMyPreferencesResponse = {
  serverId: string
  allowBotInPrivateWithoutOwner: boolean
  hideMyBots: boolean
  joinedChannels: UnattendedPrivateChannel[]
}

export function useServerMyPreferences(
  serverId: string | null | undefined,
  enabled = true,
  options?: { staleTime?: number; queryClient?: QueryClient },
) {
  const active = Boolean(serverId && enabled)
  return useQuery(
    {
      queryKey: communityKeys.serverMyPreferences(serverId ?? ""),
      queryFn: async ({ signal }) =>
        apiFetch<ServerMyPreferences>(
          `/api/community/servers/${encodeURIComponent(serverId!)}/my-preferences`,
          { signal },
        ),
      enabled: active,
      staleTime: options?.staleTime ?? 0,
    },
    options?.queryClient,
  )
}

export function useUpdateServerMyPreferences() {
  const origin = useCommunityMutationOrigin()
  const queryClient = useQueryClient()
  return useMutation<
    UpdateServerMyPreferencesResponse,
    Error,
    { serverId: string; allowBotInPrivateWithoutOwner?: boolean; hideMyBots?: boolean }
  >({
    mutationFn: async ({ serverId, allowBotInPrivateWithoutOwner, hideMyBots }) => {
      const { token } = origin.begin()
      const payload: { allowBotInPrivateWithoutOwner?: boolean; hideMyBots?: boolean } = {}
      if (allowBotInPrivateWithoutOwner !== undefined) {
        payload.allowBotInPrivateWithoutOwner = allowBotInPrivateWithoutOwner
      }
      if (hideMyBots !== undefined) {
        payload.hideMyBots = hideMyBots
      }
      return origin.request<UpdateServerMyPreferencesResponse>(
        token,
        `/api/community/servers/${encodeURIComponent(serverId)}/my-preferences`,
        {
          method: "PATCH",
          body: JSON.stringify(payload),
        },
      )
    },
    onSuccess: (data) => {
      queryClient.setQueryData<ServerMyPreferences>(
        communityKeys.serverMyPreferences(data.serverId),
        (current) => ({
          serverId: data.serverId,
          allowBotInPrivateWithoutOwner: data.allowBotInPrivateWithoutOwner,
          hideMyBots: data.hideMyBots,
          unattendedPrivateChannels: current?.unattendedPrivateChannels ?? [],
          memberOwnedBotIds: current?.memberOwnedBotIds ?? [],
        }),
      )
      void queryClient.invalidateQueries({ queryKey: communityKeys.serverMyPreferences(data.serverId) })
      void queryClient.invalidateQueries({ queryKey: communityKeys.server(data.serverId), exact: true })
      void queryClient.invalidateQueries({ queryKey: communityKeys.members(data.serverId) })
      invalidateChannelAddableMembersForServer(queryClient, data.serverId)
    },
  })
}
