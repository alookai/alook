"use client"

import { useCallback } from "react"
import { useMutation, useQueryClient } from "@tanstack/react-query"
import { useNativeMutationFacade } from "@/hooks/use-native-mutation-facade"
import type { ActiveViewGuard } from "@/lib/community/messages/message-send-input"
import { communityKeys } from "@/lib/query-keys"
import { completeCommunityPublication, publishCommunityChannelFields } from "@/lib/community-db/sync"
import { useCommunityMutationOrigin } from "../community-origin"
import { useOptimisticChannelPinMutation } from "./channel-pin"
import { webSdk } from "@/lib/alook-sdk"

export type CreateOrGetDmArgs = { userId: string; assertActive?: ActiveViewGuard }
export type CreateOrGetDmResult = { conversation: { id: string } }
export type PinDmArgs = { channelId: string; pinned: boolean; assertActive?: ActiveViewGuard }

export function usePinDm() {
  return useOptimisticChannelPinMutation<PinDmArgs>({
    mutationKey: ["community", "dm-pin"],
    persistPin: (channelId, pinned, options) => webSdk.me.setDmPin(channelId, pinned, options),
    findRelatedQueries: (queryClient) => queryClient.getQueryCache().findAll({ queryKey: communityKeys.dms() }),
    afterPersist: ({ queryClient, token, result, signal }) =>
      completeCommunityPublication(
        queryClient,
        () => publishCommunityChannelFields(queryClient, result.channelId, { pinnedAt: result.pinnedAt }, { token, signal }),
      ),
  })
}

export function useCreateOrGetDm() {
  const origin = useCommunityMutationOrigin()
  const queryClient = useQueryClient()
  type Intent = CreateOrGetDmArgs & { original: ReturnType<typeof origin.begin>["token"] }
  const native = useMutation<CreateOrGetDmResult, Error, Intent>({
    mutationFn: async ({ userId, original, assertActive }) => {
      origin.assert(original); assertActive?.()
      const resources = queryClient.getQueryCache().findAll({ queryKey: communityKeys.dms() })
      const result = await origin.request<CreateOrGetDmResult>(original, "/api/community/channels", {
        method: "POST",
        body: JSON.stringify({ type: "dm", userId }),
        signal: assertActive?.signal,
        assertActive,
      })
      origin.assert(original)
      for (const resource of resources) if (queryClient.getQueryCache().find({ queryKey: resource.queryKey, exact: true }) === resource) void queryClient.invalidateQueries({ queryKey: resource.queryKey, exact: true }, { cancelRefetch: false })
      origin.assert(original)
      assertActive?.()
      return result
    },
  })
  const capture = useCallback((input: CreateOrGetDmArgs): Intent => { input.assertActive?.(); return { ...input, original: origin.begin().token } }, [origin])
  const assertCurrent = useCallback((args: Intent) => { origin.assert(args.original); args.assertActive?.() }, [origin])
  return useNativeMutationFacade(native, capture, assertCurrent)
}
