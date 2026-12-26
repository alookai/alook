"use client"

import type { ActiveViewGuard } from "@/lib/community/messages/message-send-input"
import { communityKeys } from "@/lib/query-keys"
import { patchCanonicalCommunityChannel } from "@/lib/community-db/sync"
import { useOptimisticChannelPinMutation } from "./channel-pin"
import { webSdk } from "@/lib/alook-sdk"

export type PinThreadArgs = {
  channelId: string
  serverId?: string | null
  parentChannelId?: string | null
  pinned: boolean
  assertActive?: ActiveViewGuard
}

export function usePinThread() {
  return useOptimisticChannelPinMutation<PinThreadArgs>({
    mutationKey: ["community", "thread-pin"],
    persistPin: (channelId, pinned, options) => webSdk.me.setThreadPin(channelId, pinned, options),
    findRelatedQueries: (queryClient, registry, { channelId, serverId, parentChannelId }) => {
      const resolvedChannel = registry?.collections.channels.get(channelId)
      const resolvedServerId = serverId ?? resolvedChannel?.serverId ?? null
      const resolvedParentId = parentChannelId ?? resolvedChannel?.parentChannelId ?? null
      return [
        ...(resolvedServerId
          ? queryClient.getQueryCache().findAll({ queryKey: communityKeys.forumSidebarThreads(resolvedServerId), exact: true })
          : []),
        ...(resolvedParentId
          ? [
              ...queryClient.getQueryCache().findAll({ queryKey: communityKeys.threads(resolvedParentId) }),
              ...queryClient.getQueryCache().findAll({ queryKey: communityKeys.conversationEntries(resolvedParentId) }),
            ]
          : []),
      ]
    },
    afterCommit: ({ queryClient, channelId, result }) => {
      patchCanonicalCommunityChannel(
        queryClient,
        channelId,
        (row) => (row.pinnedAt === result.pinnedAt ? row : { ...row, pinnedAt: result.pinnedAt }),
        ["pinnedAt"],
      )
    },
  })
}
