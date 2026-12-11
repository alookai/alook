"use client"

import { useNativeMutationFacade } from "@/hooks/use-native-mutation-facade"
import type { ActiveViewGuard } from "@/lib/community/messages/message-send-input"

import { useCallback } from "react"

import { useCommunityMutationOrigin } from "../community-origin"
import { useMutation, useQueryClient } from "@tanstack/react-query"

import { communityKeys } from "@/lib/query-keys"
import {
  beginCommunityCommandRevision,
  completeCommunityPublication,
  publishCommunityChannelFields,
} from "@/lib/community-db/sync"

export type CreateOrGetDmArgs = { userId: string; assertActive?: ActiveViewGuard }
export type CreateOrGetDmResult = { conversation: { id: string } }
export type PinDmArgs = { channelId: string; pinned: boolean; assertActive?: ActiveViewGuard }
export type PinDmResult = { channelId: string; pinnedAt: string | null }

export function usePinDm() {
  const origin = useCommunityMutationOrigin()
  const queryClient = useQueryClient()
  type Intent = PinDmArgs & { original: ReturnType<typeof origin.begin>["token"] }
  const native = useMutation<PinDmResult, Error, Intent>({
    mutationKey: ["community", "dm-pin"],
    mutationFn: async ({ channelId, pinned, original, assertActive }) => {
      const assert = () => { origin.assert(original); assertActive?.() }
      assert()
      const registry = origin.registry
      const resources = queryClient.getQueryCache().findAll({ queryKey: communityKeys.dms() })
      for (const resource of resources) {
        if (queryClient.getQueryCache().find({ queryKey: resource.queryKey, exact: true }) === resource) {
          await queryClient.cancelQueries({ queryKey: resource.queryKey, exact: true })
        }
      }
      assert()
      const token = beginCommunityCommandRevision(queryClient, original)
      const optimisticPinnedAt = pinned ? new Date().toISOString() : null
      let result: PinDmResult = { channelId, pinnedAt: optimisticPinnedAt }
      const persist = async () => {
        result = await origin.request<PinDmResult>(token, `/api/community/users/me/dms/${channelId}/pin`, {
          method: pinned ? "PUT" : "DELETE",
          signal: assertActive?.signal,
          assertActive: assert,
        })
        assert()
        await completeCommunityPublication(
          queryClient,
          () => publishCommunityChannelFields(queryClient, result.channelId, { pinnedAt: result.pinnedAt }, { token, signal: assertActive?.signal }),
        )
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
  const capture = useCallback((input: PinDmArgs): Intent => {
    input.assertActive?.()
    return { ...input, original: origin.begin().token }
  }, [origin])
  const assertCurrent = useCallback((args: Intent) => {
    origin.assert(args.original)
    args.assertActive?.()
  }, [origin])
  return useNativeMutationFacade(native, capture, assertCurrent)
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
