"use client"

import { useCallback } from "react"
import { useMutation, useQueryClient, type Query } from "@tanstack/react-query"
import { useNativeMutationFacade } from "@/hooks/use-native-mutation-facade"
import type { ApiRequestOptions } from "@/lib/api/client"
import type { ActiveViewGuard } from "@/lib/community/messages/message-send-input"
import { useCommunityMutationOrigin } from "../community-origin"
import { beginCommunityCommandRevision } from "@/lib/community-db/sync"

type ChannelPinResult = {
  channelId: string
  pinnedAt: string | null
}

type ChannelPinBaseArgs = {
  channelId: string
  pinned: boolean
  assertActive?: ActiveViewGuard
}

export function useOptimisticChannelPinMutation<TArgs extends ChannelPinBaseArgs>(config: {
  mutationKey: readonly string[]
  persistPin: (channelId: string, pinned: boolean, options: ApiRequestOptions) => Promise<ChannelPinResult>
  findRelatedQueries: (
    queryClient: ReturnType<typeof useQueryClient>,
    registry: ReturnType<typeof useCommunityMutationOrigin>["registry"],
    args: TArgs,
  ) => Query[]
  afterPersist?: (args: {
    queryClient: ReturnType<typeof useQueryClient>
    token: ReturnType<typeof beginCommunityCommandRevision>
    result: ChannelPinResult
    signal?: AbortSignal
  }) => unknown
  afterCommit?: (args: {
    queryClient: ReturnType<typeof useQueryClient>
    channelId: string
    result: ChannelPinResult
  }) => void
}) {
  const origin = useCommunityMutationOrigin()
  const queryClient = useQueryClient()
  type Intent = TArgs & { original: ReturnType<typeof origin.begin>["token"] }
  const native = useMutation<ChannelPinResult, Error, Intent>({
    mutationKey: [...config.mutationKey],
    mutationFn: async (args) => {
      const { channelId, pinned, original, assertActive } = args
      const assert = () => { origin.assert(original); assertActive?.() }
      assert()
      const registry = origin.registry
      const resources = config.findRelatedQueries(queryClient, registry, args)
      for (const resource of resources) {
        if (queryClient.getQueryCache().find({ queryKey: resource.queryKey, exact: true }) === resource) {
          await queryClient.cancelQueries({ queryKey: resource.queryKey, exact: true })
        }
      }
      assert()
      const token = beginCommunityCommandRevision(queryClient, original)
      const optimisticPinnedAt = pinned ? new Date().toISOString() : null
      let result: ChannelPinResult = { channelId, pinnedAt: optimisticPinnedAt }
      const persist = async () => {
        result = await origin.runWith(
          token,
          (options) => config.persistPin(channelId, pinned, options),
          { signal: assertActive?.signal, assertActive: assert },
        )
        assert()
        if (config.afterPersist) {
          await config.afterPersist({ queryClient, token, result, signal: assertActive?.signal })
        }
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
        config.afterCommit?.({ queryClient, channelId, result })
      } else {
        await persist()
      }
      assert()
      for (const resource of resources) {
        if (queryClient.getQueryCache().find({ queryKey: resource.queryKey, exact: true }) === resource) {
          void queryClient.invalidateQueries({ queryKey: resource.queryKey, exact: true }, { cancelRefetch: false })
        }
      }
      return result
    },
  })
  const capture = useCallback((input: TArgs): Intent => {
    input.assertActive?.()
    return { ...input, original: origin.begin().token }
  }, [origin])
  const assertCurrent = useCallback((args: Intent) => {
    origin.assert(args.original)
    args.assertActive?.()
  }, [origin])
  return useNativeMutationFacade(native, capture, assertCurrent)
}
