"use client"

import { useState } from "react"
import { useMutation, useQuery, useQueryClient, type QueryClient } from "@tanstack/react-query"
import type { AlookServerBotPreference, BotAccessMode } from "@alook/sdk"
import { toast } from "sonner"
import {
  community_settings_bot_privacy_update_failed,
} from "#paraglide/messages/community_settings_bot_privacy_update_failed"
import { community_settings_bot_privacy_updated } from "#paraglide/messages/community_settings_bot_privacy_updated"
import { webSdk } from "@/lib/alook-sdk"
import { toastApiError } from "@/lib/api/client"
import { SERVER_ERROR_MAP } from "@/lib/community/servers/server-error-map"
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
  botAccessMode?: BotAccessMode
  unattendedPrivateChannels: UnattendedPrivateChannel[]
  memberOwnedBotIds?: string[]
  botPreferences?: AlookServerBotPreference[]
}

export type UpdateServerMyPreferencesInput = {
  serverId: string
  botId?: string
  allowBotInPrivateWithoutOwner?: boolean
  hideMyBots?: boolean
  botAccessMode?: BotAccessMode
}

export type UpdateServerMyPreferencesResponse = ServerMyPreferences & {
  joinedChannels: UnattendedPrivateChannel[]
}

export type AllServerMyPreferencesResponse = {
  preferences: ServerMyPreferences[]
}

function invalidateServerPrivacyQueries(queryClient: QueryClient, serverId: string) {
  void queryClient.invalidateQueries({ queryKey: communityKeys.serverMyPreferences(serverId) })
  void queryClient.invalidateQueries({ queryKey: communityKeys.allServerMyPreferences() })
  void queryClient.invalidateQueries({ queryKey: communityKeys.server(serverId), exact: true })
  void queryClient.invalidateQueries({ queryKey: communityKeys.members(serverId) })
  invalidateChannelAddableMembersForServer(queryClient, serverId)
}

function applyServerPreferencesToCache(
  queryClient: QueryClient,
  data: UpdateServerMyPreferencesResponse,
) {
  const merge = (current?: ServerMyPreferences): ServerMyPreferences => {
    const botPreferences = data.botPreferences ?? current?.botPreferences
    const botAccessMode = data.botAccessMode ?? current?.botAccessMode
    return {
      serverId: data.serverId,
      allowBotInPrivateWithoutOwner: data.allowBotInPrivateWithoutOwner,
      hideMyBots: data.hideMyBots,
      ...(botAccessMode ? { botAccessMode } : {}),
      unattendedPrivateChannels: current?.unattendedPrivateChannels ?? [],
      memberOwnedBotIds:
        data.memberOwnedBotIds
        ?? botPreferences?.map((bot) => bot.botId)
        ?? current?.memberOwnedBotIds
        ?? [],
      ...(botPreferences ? { botPreferences } : {}),
    }
  }
  queryClient.setQueryData<ServerMyPreferences>(
    communityKeys.serverMyPreferences(data.serverId),
    (current) => merge(current),
  )
  queryClient.setQueryData<AllServerMyPreferencesResponse>(
    communityKeys.allServerMyPreferences(),
    (current) => {
      if (!current) return current
      const exists = current.preferences.some((item) => item.serverId === data.serverId)
      return {
        preferences: exists
          ? current.preferences.map((item) => (item.serverId === data.serverId ? merge(item) : item))
          : [...current.preferences, merge()],
      }
    },
  )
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
      queryFn: ({ signal }) =>
        webSdk.servers.getMyPreferences<ServerMyPreferences>(serverId!, { signal }),
      enabled: active,
      staleTime: options?.staleTime ?? 0,
    },
    options?.queryClient,
  )
}

export function useUpdateServerMyPreferences() {
  const origin = useCommunityMutationOrigin()
  const queryClient = useQueryClient()
  return useMutation<UpdateServerMyPreferencesResponse, Error, UpdateServerMyPreferencesInput>({
    mutationFn: async ({ serverId, botId, allowBotInPrivateWithoutOwner, hideMyBots, botAccessMode }) => {
      const { token } = origin.begin()
      const payload = {
        ...(botId !== undefined ? { botId } : {}),
        ...(allowBotInPrivateWithoutOwner !== undefined ? { allowBotInPrivateWithoutOwner } : {}),
        ...(hideMyBots !== undefined ? { hideMyBots } : {}),
        ...(botAccessMode !== undefined ? { botAccessMode } : {}),
      }
      return origin.runWith(token, (options) =>
        webSdk.servers.updateMyPreferences<UpdateServerMyPreferencesResponse>(
          serverId,
          payload,
          options,
        ),
      )
    },
    onSuccess: (data) => {
      void queryClient.cancelQueries({ queryKey: communityKeys.serverMyPreferences(data.serverId) })
      void queryClient.cancelQueries({ queryKey: communityKeys.allServerMyPreferences() })
      applyServerPreferencesToCache(queryClient, data)
      invalidateServerPrivacyQueries(queryClient, data.serverId)
    },
  })
}

function stepCount(prev: ReadonlyMap<string, number>, key: string, delta: 1 | -1) {
  const nextCount = (prev.get(key) ?? 0) + delta
  if (nextCount < 0) return prev
  const next = new Map(prev)
  if (nextCount === 0) next.delete(key)
  else next.set(key, nextCount)
  return next
}

export function useServerPrivacyMutation() {
  const updatePrefs = useUpdateServerMyPreferences()
  const [pendingKeys, setPendingKeys] = useState<ReadonlyMap<string, number>>(() => new Map())

  const updatePrivacy = (input: UpdateServerMyPreferencesInput) => {
    const key = input.botId ? `${input.serverId}\u0000${input.botId}` : input.serverId
    setPendingKeys((prev) => stepCount(prev, key, 1))
    return updatePrefs
      .mutateAsync(input)
      .then((res) => {
        toast(community_settings_bot_privacy_updated())
        return res
      })
      .catch((error) => {
        toastApiError(error, community_settings_bot_privacy_update_failed(), {
          map: SERVER_ERROR_MAP,
        })
        return undefined
      })
      .finally(() => {
        setPendingKeys((prev) => stepCount(prev, key, -1))
      })
  }

  const pendingServerIds = new Set<string>()
  for (const key of pendingKeys.keys()) {
    if (!key.includes("\u0000")) pendingServerIds.add(key)
  }

  const getPendingBotIds = (serverId: string): ReadonlySet<string> => {
    const prefix = `${serverId}\u0000`
    const ids = new Set<string>()
    for (const key of pendingKeys.keys()) {
      if (key.startsWith(prefix)) ids.add(key.slice(prefix.length))
    }
    return ids
  }

  return {
    updatePrivacy,
    isServerPending: (serverId: string) => pendingServerIds.has(serverId),
    pendingServerIds: pendingServerIds as ReadonlySet<string>,
    getPendingBotIds,
  }
}
