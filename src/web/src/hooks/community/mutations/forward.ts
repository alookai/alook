"use client"

import { useCallback } from "react"
import { nanoid } from "nanoid"
import { useMutation, useQueryClient } from "@tanstack/react-query"
import type { CommunityMessageResource } from "@alook/shared"
import { useNativeMutationFacade } from "@/hooks/use-native-mutation-facade"
import type { ActiveViewGuard } from "@/lib/community/messages/message-send-input"
import { webSdk } from "@/lib/alook-sdk"
import {
  preloadCanonicalMessageSignContext,
  resolveCanonicalMessageSignSpec,
} from "@/lib/community/messages/owner-message-sign-context"
import { withOwnerSign } from "@/lib/owner-auth/egress-stub"
import { useCommunityMutationOrigin } from "../community-origin"
import { resolveMessageConversationType } from "./messages"
import { captureFirstHumanMessage } from "@/lib/product-analytics"
import { communityKeys } from "@/lib/query-keys"

export type ForwardMessagesArgs = {
  sourceChannelId: string
  messageIds: string[]
  targetChannelId: string
  comment?: string
  assertActive?: ActiveViewGuard
}

export type ForwardMessagesResult = {
  channelId: string
  message: CommunityMessageResource
  deduped?: boolean
}

export function useForwardMessages() {
  const origin = useCommunityMutationOrigin()
  const queryClient = useQueryClient()
  type Intent = ForwardMessagesArgs & {
    nonce: string
    original: ReturnType<typeof origin.begin>["token"]
  }

  const native = useMutation<ForwardMessagesResult, Error, Intent>({
    mutationKey: ["community", "forward-messages"],
    mutationFn: async ({
      sourceChannelId,
      messageIds,
      targetChannelId,
      comment,
      nonce,
      original,
      assertActive,
    }) => {
      origin.assert(original)
      assertActive?.()
      await preloadCanonicalMessageSignContext(origin.registry)
      origin.assert(original)
      assertActive?.()
      const signSpec = resolveCanonicalMessageSignSpec(origin.registry, targetChannelId, original.viewerId)
      const result = await origin.runWith(
        original,
        (options) =>
          webSdk.messages.forward<ForwardMessagesResult>(
            {
              sourceChannelId,
              messageIds,
              targetChannelId,
              ...(comment?.trim() ? { comment: comment.trim() } : {}),
              nonce,
            },
            withOwnerSign(options, signSpec),
          ),
        { signal: assertActive?.signal, assertActive },
      )
      origin.assert(original)
      captureFirstHumanMessage(
        original.viewerId,
        resolveMessageConversationType(origin.registry, targetChannelId),
        () => origin.assert(original),
      )
      void queryClient.invalidateQueries({ queryKey: communityKeys.dms(), exact: true }, { cancelRefetch: false })
      return result
    },
  })

  const capture = useCallback(
    (input: ForwardMessagesArgs): Intent => {
      input.assertActive?.()
      return {
        ...input,
        nonce: nanoid(),
        original: origin.begin().token,
      }
    },
    [origin],
  )

  const assertCurrent = useCallback(
    (args: Intent) => {
      origin.assert(args.original)
      args.assertActive?.()
    },
    [origin],
  )

  return useNativeMutationFacade(native, capture, assertCurrent)
}
