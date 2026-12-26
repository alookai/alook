"use client"

import { useState } from "react"
import { useMutation, useQuery, useQueryClient, type QueryClient } from "@tanstack/react-query"
import type { AlookServerBotPreference } from "@alook/sdk"
import { toast } from "sonner"
import { webSdk } from "@/lib/alook-sdk"
import { toastApiError } from "@/lib/api/client"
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
  botPreferences?: AlookServerBotPreference[]
}

export type UpdateServerMyPreferencesResponse = {
  serverId: string
  allowBotInPrivateWithoutOwner: boolean
  hideMyBots: boolean
  joinedChannels: UnattendedPrivateChannel[]
  botPreferences?: AlookServerBotPreference[]
}

type UpdateBotServerPreferencesResponse = {
  serverId: string
  botId: string
  hideMyBots: boolean
  allowBotInPrivateWithoutOwner: boolean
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

function patchBotPreferenceList(
  current: ServerMyPreferences | undefined,
  updated: UpdateBotServerPreferencesResponse,
): AlookServerBotPreference[] {
  const existing =
    current?.botPreferences
    ?? (current?.memberOwnedBotIds ?? []).map((botId) => ({
      botId,
      hideMyBots: current?.hideMyBots ?? true,
      allowBotInPrivateWithoutOwner: current?.allowBotInPrivateWithoutOwner ?? false,
    }))
  const found = existing.some((item) => item.botId === updated.botId)
  if (!found) {
    return [
      ...existing,
      {
        botId: updated.botId,
        hideMyBots: updated.hideMyBots,
        allowBotInPrivateWithoutOwner: updated.allowBotInPrivateWithoutOwner,
      },
    ]
  }
  return existing.map((item) =>
    item.botId === updated.botId
      ? {
          botId: item.botId,
          hideMyBots: updated.hideMyBots,
          allowBotInPrivateWithoutOwner: updated.allowBotInPrivateWithoutOwner,
        }
      : item,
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
        (options) =>
          webSdk.servers.updateMyPreferences<UpdateServerMyPreferencesResponse>(
            serverId,
            payload,
            options,
          ),
      )
    },
    onSuccess: (data, variables) => {
      void queryClient.cancelQueries({ queryKey: communityKeys.serverMyPreferences(data.serverId) })
      void queryClient.cancelQueries({ queryKey: communityKeys.allServerMyPreferences() })
      const mergeBotPrefs = (existing?: AlookServerBotPreference[]) => {
        if (data.botPreferences) return data.botPreferences
        if (!existing) return undefined
        return existing.map((bot) => ({
          botId: bot.botId,
          hideMyBots: variables.hideMyBots !== undefined ? data.hideMyBots : bot.hideMyBots,
          allowBotInPrivateWithoutOwner:
            variables.allowBotInPrivateWithoutOwner !== undefined
              ? data.allowBotInPrivateWithoutOwner
              : bot.allowBotInPrivateWithoutOwner,
        }))
      }
      queryClient.setQueryData<ServerMyPreferences>(
        communityKeys.serverMyPreferences(data.serverId),
        (current) => {
          const nextBotPreferences = mergeBotPrefs(current?.botPreferences)
          return {
            serverId: data.serverId,
            allowBotInPrivateWithoutOwner: data.allowBotInPrivateWithoutOwner,
            hideMyBots: data.hideMyBots,
            unattendedPrivateChannels: current?.unattendedPrivateChannels ?? [],
            memberOwnedBotIds:
              current?.memberOwnedBotIds
              ?? nextBotPreferences?.map((bot) => bot.botId)
              ?? [],
            ...(nextBotPreferences ? { botPreferences: nextBotPreferences } : {}),
          }
        },
      )
      queryClient.setQueryData<AllServerMyPreferencesResponse>(
        communityKeys.allServerMyPreferences(),
        (current) => {
          if (!current) return current
          const exists = current.preferences.some((item) => item.serverId === data.serverId)
          const preferences = exists
            ? current.preferences.map((item) => {
                if (item.serverId !== data.serverId) return item
                const nextBotPreferences = mergeBotPrefs(item.botPreferences)
                return {
                  ...item,
                  allowBotInPrivateWithoutOwner: data.allowBotInPrivateWithoutOwner,
                  hideMyBots: data.hideMyBots,
                  ...(nextBotPreferences
                    ? {
                        memberOwnedBotIds: nextBotPreferences.map((bot) => bot.botId),
                        botPreferences: nextBotPreferences,
                      }
                    : {}),
                }
              })
            : [
                ...current.preferences,
                {
                  serverId: data.serverId,
                  allowBotInPrivateWithoutOwner: data.allowBotInPrivateWithoutOwner,
                  hideMyBots: data.hideMyBots,
                  unattendedPrivateChannels: [],
                  memberOwnedBotIds: data.botPreferences?.map((bot) => bot.botId) ?? [],
                  ...(data.botPreferences ? { botPreferences: data.botPreferences } : {}),
                },
              ]
          return { preferences }
        },
      )
      invalidateServerPrivacyQueries(queryClient, data.serverId)
    },
  })
}

function useUpdateBotServerPreferences() {
  const origin = useCommunityMutationOrigin()
  const queryClient = useQueryClient()
  return useMutation<
    UpdateBotServerPreferencesResponse,
    Error,
    { serverId: string; botId: string; allowBotInPrivateWithoutOwner?: boolean; hideMyBots?: boolean }
  >({
    mutationFn: async ({ serverId, botId, allowBotInPrivateWithoutOwner, hideMyBots }) => {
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
        (options) =>
          webSdk.servers.updateMyBotPreferences<UpdateBotServerPreferencesResponse>(
            serverId,
            botId,
            payload,
            options,
          ),
      )
    },
    onSuccess: (data) => {
      void queryClient.cancelQueries({ queryKey: communityKeys.serverMyPreferences(data.serverId) })
      void queryClient.cancelQueries({ queryKey: communityKeys.allServerMyPreferences() })
      queryClient.setQueryData<ServerMyPreferences>(
        communityKeys.serverMyPreferences(data.serverId),
        (current) => {
          if (!current) return current
          const botPreferences = patchBotPreferenceList(current, data)
          return {
            ...current,
            memberOwnedBotIds: botPreferences.map((bot) => bot.botId),
            botPreferences,
          }
        },
      )
      queryClient.setQueryData<AllServerMyPreferencesResponse>(
        communityKeys.allServerMyPreferences(),
        (current) => {
          if (!current) return current
          return {
            preferences: current.preferences.map((item) => {
              if (item.serverId !== data.serverId) return item
              const botPreferences = patchBotPreferenceList(item, data)
              return {
                ...item,
                memberOwnedBotIds: botPreferences.map((bot) => bot.botId),
                botPreferences,
              }
            }),
          }
        },
      )
      invalidateServerPrivacyQueries(queryClient, data.serverId)
    },
  })
}

function incrementCount(prev: ReadonlyMap<string, number>, key: string) {
  const next = new Map(prev)
  next.set(key, (next.get(key) ?? 0) + 1)
  return next
}

function decrementCount(prev: ReadonlyMap<string, number>, key: string) {
  const current = prev.get(key) ?? 0
  if (current <= 0) return prev
  const next = new Map(prev)
  if (current === 1) next.delete(key)
  else next.set(key, current - 1)
  return next
}

export function useServerPrivacyMutation() {
  const updatePrefs = useUpdateServerMyPreferences()
  const updateBotPrefs = useUpdateBotServerPreferences()
  const [pendingCounts, setPendingCounts] = useState<ReadonlyMap<string, number>>(() => new Map())
  const [pendingBotCounts, setPendingBotCounts] = useState<ReadonlyMap<string, number>>(
    () => new Map(),
  )

  const updateServerPrivacy = (input: {
    serverId: string
    allowBotInPrivateWithoutOwner?: boolean
    hideMyBots?: boolean
  }) => {
    const { serverId } = input
    setPendingCounts((prev) => incrementCount(prev, serverId))
    return updatePrefs
      .mutateAsync(input)
      .then((res) => {
        toast("Bot privacy updated")
        return res
      })
      .catch((error) => {
        toastApiError(error, "Failed to update bot privacy")
        return undefined
      })
      .finally(() => {
        setPendingCounts((prev) => decrementCount(prev, serverId))
      })
  }

  const updateBotPrivacy = (input: {
    serverId: string
    botId: string
    allowBotInPrivateWithoutOwner?: boolean
    hideMyBots?: boolean
  }) => {
    const key = `${input.serverId}\u0000${input.botId}`
    setPendingBotCounts((prev) => incrementCount(prev, key))
    return updateBotPrefs
      .mutateAsync(input)
      .then((res) => {
        toast("Bot privacy updated")
        return res
      })
      .catch((error) => {
        toastApiError(error, "Failed to update bot privacy")
        return undefined
      })
      .finally(() => {
        setPendingBotCounts((prev) => decrementCount(prev, key))
      })
  }

  const getPendingBotIds = (serverId: string): ReadonlySet<string> => {
    const prefix = `${serverId}\u0000`
    const ids = new Set<string>()
    for (const [key, count] of pendingBotCounts) {
      if (count > 0 && key.startsWith(prefix)) ids.add(key.slice(prefix.length))
    }
    return ids
  }

  return {
    updateServerPrivacy,
    updateBotPrivacy,
    isServerPending: (serverId: string) => (pendingCounts.get(serverId) ?? 0) > 0,
    pendingServerIds: new Set(pendingCounts.keys()) as ReadonlySet<string>,
    getPendingBotIds,
  }
}
