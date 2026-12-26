"use client"

import { useMutation, useQuery, useQueryClient, type QueryClient } from "@tanstack/react-query"
import { webSdk } from "@/lib/alook-sdk"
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

export type AllServerMyPreferencesResponse = {
  preferences: ServerMyPreferences[]
}

export function useAllServerMyPreferences(
  enabled = true,
  options?: { staleTime?: number; queryClient?: QueryClient },
) {
  return useQuery(
    {
      queryKey: communityKeys.allServerMyPreferences(),
      queryFn: ({ signal }) =>
        webSdk.servers.listMyPreferences<AllServerMyPreferencesResponse>({ signal }),
      enabled,
      staleTime: options?.staleTime ?? 0,
    },
    options?.queryClient,
  )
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
      queryFn: ({ signal }) => webSdk.servers.getMyPreferences<ServerMyPreferences>(serverId!, { signal }),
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
      return origin.runWith(
        token,
        (options) => webSdk.servers.updateMyPreferences<UpdateServerMyPreferencesResponse>(serverId, payload, options),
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
      queryClient.setQueryData<AllServerMyPreferencesResponse>(
        communityKeys.allServerMyPreferences(),
        (current) => {
          if (!current) return current
          const exists = current.preferences.some((item) => item.serverId === data.serverId)
          const preferences = exists
            ? current.preferences.map((item) =>
                item.serverId === data.serverId
                  ? {
                      ...item,
                      allowBotInPrivateWithoutOwner: data.allowBotInPrivateWithoutOwner,
                      hideMyBots: data.hideMyBots,
                    }
                  : item,
              )
            : [
                ...current.preferences,
                {
                  serverId: data.serverId,
                  allowBotInPrivateWithoutOwner: data.allowBotInPrivateWithoutOwner,
                  hideMyBots: data.hideMyBots,
                  unattendedPrivateChannels: [],
                  memberOwnedBotIds: [],
                },
              ]
          return { preferences }
        },
      )
      void queryClient.invalidateQueries({ queryKey: communityKeys.serverMyPreferences(data.serverId) })
      void queryClient.invalidateQueries({ queryKey: communityKeys.allServerMyPreferences() })
      void queryClient.invalidateQueries({ queryKey: communityKeys.server(data.serverId), exact: true })
      void queryClient.invalidateQueries({ queryKey: communityKeys.members(data.serverId) })
      invalidateChannelAddableMembersForServer(queryClient, data.serverId)
    },
  })
}
