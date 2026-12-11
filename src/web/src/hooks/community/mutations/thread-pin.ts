"use client"

import { useCallback } from "react"
import { useMutation, useQueryClient } from "@tanstack/react-query"
import { useNativeMutationFacade } from "@/hooks/use-native-mutation-facade"
import type { ActiveViewGuard } from "@/lib/community/messages/message-send-input"
import { useCommunityMutationOrigin } from "../community-origin"
import { communityKeys } from "@/lib/query-keys"
import { beginCommunityCommandRevision, patchCanonicalCommunityChannel } from "@/lib/community-db/sync"

export type PinThreadArgs = {
  channelId: string
  serverId?: string | null
  parentChannelId?: string | null
  pinned: boolean
  assertActive?: ActiveViewGuard
}

export type PinThreadResult = {
  channelId: string
  pinnedAt: string | null
}

export function usePinThread() {
  const origin = useCommunityMutationOrigin()
  const queryClient = useQueryClient()
  type Intent = PinThreadArgs & { original: ReturnType<typeof origin.begin>["token"] }
  const native = useMutation<PinThreadResult, Error, Intent>({
    mutationKey: ["community", "thread-pin"],
    mutationFn: async ({ channelId, serverId, parentChannelId, pinned, original, assertActive }) => {
      const assert = () => { origin.assert(original); assertActive?.() }
      assert()
      const registry = origin.registry
      const resolvedChannel = registry?.collections.channels.get(channelId)
      const resolvedServerId = serverId ?? resolvedChannel?.serverId ?? null
      const resolvedParentId = parentChannelId ?? resolvedChannel?.parentChannelId ?? null

      const relatedQueries = [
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
      for (const resource of relatedQueries) {
        if (queryClient.getQueryCache().find({ queryKey: resource.queryKey, exact: true }) === resource) {
          await queryClient.cancelQueries({ queryKey: resource.queryKey, exact: true })
        }
      }
      assert()

      const token = beginCommunityCommandRevision(queryClient, original)
      const optimisticPinnedAt = pinned ? new Date().toISOString() : null
      let result: PinThreadResult = { channelId, pinnedAt: optimisticPinnedAt }
      const persist = async () => {
        result = await origin.request<PinThreadResult>(token, `/api/community/users/me/threads/${channelId}/pin`, {
          method: pinned ? "PUT" : "DELETE",
          signal: assertActive?.signal,
          assertActive: assert,
        })
        assert()
      }

      if (registry) {
        await registry.ready
        assert()
        const transaction = registry.dbClient.createTransaction({ autoCommit: false, mutationFn: persist })
        transaction.mutate(() => {
          if (registry.collections.channels.has(channelId)) {
            registry.collections.channels.update(channelId, (row) => {
              row.pinnedAt = optimisticPinnedAt
            })
          }
        })
        try {
          if (transaction.mutations.length) await transaction.commit()
          else await persist()
        } catch (error) {
          assert()
          throw error
        }
        patchCanonicalCommunityChannel(
          queryClient,
          channelId,
          (row) => (row.pinnedAt === result.pinnedAt ? row : { ...row, pinnedAt: result.pinnedAt }),
          ["pinnedAt"],
        )
      } else {
        await persist()
      }

      assert()
      for (const resource of relatedQueries) {
        if (queryClient.getQueryCache().find({ queryKey: resource.queryKey, exact: true }) === resource) {
          void queryClient.invalidateQueries({ queryKey: resource.queryKey, exact: true }, { cancelRefetch: false })
        }
      }
      return result
    },
  })
  const capture = useCallback((input: PinThreadArgs): Intent => {
    input.assertActive?.()
    return { ...input, original: origin.begin().token }
  }, [origin])
  const assertCurrent = useCallback((args: Intent) => {
    origin.assert(args.original)
    args.assertActive?.()
  }, [origin])
  return useNativeMutationFacade(native, capture, assertCurrent)
}
