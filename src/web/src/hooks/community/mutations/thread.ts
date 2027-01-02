"use client"

import { useCallback } from "react"
import { useMutation, useQueryClient } from "@tanstack/react-query"
import { CommunityChannelResourceSchema, type CommunityChannelResource } from "@alook/shared"
import { useNativeMutationFacade } from "@/hooks/use-native-mutation-facade"
import { webSdk } from "@/lib/alook-sdk"
import {
  completeCommunityPublication,
  publishCommunityCreatedChannel,
} from "@/lib/community-db/sync"
import type { ActiveViewGuard } from "@/lib/community/messages/message-send-input"
import { extractPositiveOpenerSeq } from "@/lib/community/messages/owner-message-sign-context"
import { seedCreatedThreadEntry } from "@/lib/community/navigation/conversation-entry"
import { communityKeys } from "@/lib/query-keys"
import { useCommunityMutationOrigin } from "../community-origin"

export type CreateThreadArgs = {
  assertActive?: ActiveViewGuard
  serverId: string | null
  channelId: string // parent channel — used to invalidate the threads list
  messageId?: string
  name: string
}

export type CreateThreadResult = CommunityChannelResource

export function useCreateThread() {
  const origin = useCommunityMutationOrigin()
  const queryClient = useQueryClient()
  type Intent = CreateThreadArgs & {
    original: ReturnType<typeof origin.begin>["token"]
    resource: ReturnType<ReturnType<typeof queryClient.getQueryCache>["find"]>
  }
  const native = useMutation<CreateThreadResult, Error, Intent>({
    mutationFn: async (args) => {
      const token = args.original
      origin.assert(token)
      args.assertActive?.()
      await origin.registry?.ready
      origin.assert(token)
      args.assertActive?.()
      await Promise.all([
        origin.registry!.collections.channels.preload(),
        origin.registry!.collections.messages.preload(),
      ])
      origin.assert(token)
      args.assertActive?.()
      const body = args.messageId
        ? { type: "thread" as const, messageId: args.messageId, name: args.name }
        : { type: "thread" as const, parentChannelId: args.channelId, name: args.name }
      const data = await origin.runWith(
        token,
        (options) => webSdk.channels.create<CreateThreadResult>(body, options),
        { signal: args.assertActive?.signal, assertActive: args.assertActive },
      )
      origin.assert(token)
      args.assertActive?.()
      const channel = CommunityChannelResourceSchema.parse(data)
      if (
        channel.type !== "thread"
        || channel.serverId !== args.serverId
        || channel.parentChannelId !== args.channelId
        || (args.messageId && channel.parentMessageId !== args.messageId)
      ) {
        throw new Error("Created thread scope mismatch")
      }
      const proof = { token, signal: args.assertActive?.signal }
      const cachedSeq = args.messageId
        ? origin.registry?.collections.messages.get(args.messageId)?.seq
        : undefined
      const openerSeq = extractPositiveOpenerSeq(data, cachedSeq)
      await completeCommunityPublication(
        queryClient,
        () => publishCommunityCreatedChannel(
          queryClient,
          { ...channel, ...(openerSeq !== undefined ? { openerSeq } : {}), pending: false },
          proof,
        ),
      )
      if (args.messageId) await seedCreatedThreadEntry(queryClient, channel, args.messageId, proof)
      const threadsKey = communityKeys.threads(args.channelId)
      if (
        args.resource
        && queryClient.getQueryCache().find({ queryKey: threadsKey, exact: true }) === args.resource
      ) {
        void queryClient.invalidateQueries(
          { queryKey: threadsKey, exact: true },
          { cancelRefetch: false },
        ).catch(() => undefined)
      }
      return data
    },
  })
  const capture = useCallback((input: CreateThreadArgs): Intent => {
    input.assertActive?.()
    return {
      ...input,
      original: origin.begin().token,
      resource: queryClient.getQueryCache().find({
        queryKey: communityKeys.threads(input.channelId),
        exact: true,
      }),
    }
  }, [origin, queryClient])
  const assertCurrent = useCallback((args: Intent) => {
    origin.assert(args.original)
    args.assertActive?.()
  }, [origin])
  return useNativeMutationFacade(native, capture, assertCurrent)
}
