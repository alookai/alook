"use client"

import { useLayoutEffect } from "react"
import { useQuery, useQueryClient, type QueryClient } from "@tanstack/react-query"
import type { ChannelDefaultNotificationLevel } from "@alook/shared"
import { apiFetch } from "@/lib/api/client"
import { getCommunityDbRegistry } from "@/lib/community-db/collections"
import { loadBotDirectory } from "@/lib/community/bots/bot-directory-read"
import { retireBotDirectoryScopes } from "@/lib/community/bots/bot-directory-lifecycle"
import { ApiError } from "@/lib/errors"
import { communityKeys } from "@/lib/query-keys"


export type AdminChannel = {
  id: string
  name: string
  type: "text" | "forum"
  category: { id: string; name: string; private: boolean } | null
  creator: { name: string; handle: string } | null
  createdAt: string
  defaultNotificationLevel?: ChannelDefaultNotificationLevel | null
  hasChannelAccess?: boolean
}

export function patchCachedAdminChannel(
  queryClient: QueryClient,
  serverId: string,
  channelId: string,
  patch: Partial<Pick<AdminChannel, "name" | "defaultNotificationLevel">>,
) {
  queryClient.setQueryData<{ channels: AdminChannel[]; observed?: boolean }>(communityKeys.adminChannels(serverId), (current) => {
    if (!current?.channels.some((c) => c.id === channelId)) return current
    return { ...current, channels: current.channels.map((c) => (c.id === channelId ? { ...c, ...patch } : c)) }
  })
}

export function useServerAdminChannels(serverId: string | null, isAdmin: boolean) {
  const client = useQueryClient()
  const enabled = Boolean(serverId && isAdmin)
  useLayoutEffect(() => {
    const registry = getCommunityDbRegistry(client)
    if (registry && serverId && !isAdmin) void retireBotDirectoryScopes(registry, [{ kind: "server-admin", id: serverId }]).catch(error => console.error("Admin directory retirement failed", error))
  }, [client, serverId, isAdmin])
  const query = useQuery({
    queryKey: communityKeys.adminChannels(enabled ? serverId! : "__none__"),
    queryFn: (context) =>
      loadBotDirectory<{ channels: AdminChannel[] }>(
        context,
        (options) =>
          apiFetch<{ channels: AdminChannel[] }>(
            `/api/community/servers/${serverId}/channels/admin`,
            options,
          ),
      ),
    enabled,
    staleTime: 60_000,
    retry: false,
  })
  const forbidden = query.error instanceof ApiError && [401, 403].includes(query.error.status)
  return {
    ...query,
    channels: enabled && !forbidden ? query.data?.channels : undefined,
    forbidden,
  }
}
