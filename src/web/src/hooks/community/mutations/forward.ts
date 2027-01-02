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
  resolveOrHydrateCanonicalMessageSignSpec,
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

type SignedTargetBaseArgs = {
  targetChannelId: string
  assertActive?: ActiveViewGuard
}

type SignedMessageRunOptions = {
  signedOptions: ReturnType<typeof withOwnerSign>
  nonce: string
}

export function useSignedTargetMessageMutation<TArgs extends SignedTargetBaseArgs, TResult>(
  mutationKey: readonly unknown[],
  execute: (
    args: TArgs,
    ctx: {
      run: <T>(fn: (runCtx: SignedMessageRunOptions) => Promise<T>) => Promise<T>
    },
  ) => Promise<TResult>,
) {
  const origin = useCommunityMutationOrigin()
  const queryClient = useQueryClient()
  type Intent = TArgs & {
    nonce: string
    original: ReturnType<typeof origin.begin>["token"]
  }

  const native = useMutation<TResult, Error, Intent>({
    mutationKey,
    mutationFn: async (intent) => {
      const { targetChannelId, nonce, original, assertActive } = intent
      origin.assert(original)
      assertActive?.()
      await preloadCanonicalMessageSignContext(origin.registry)
      origin.assert(original)
      assertActive?.()
      const signSpec = await resolveOrHydrateCanonicalMessageSignSpec(
        queryClient,
        origin.registry,
        targetChannelId,
        original.viewerId,
      )
      origin.assert(original)
      assertActive?.()
      const result = await execute(intent, {
        run: (fn) =>
          origin.runWith(
            original,
            (options) => fn({ signedOptions: withOwnerSign(options, signSpec), nonce }),
            { signal: assertActive?.signal, assertActive },
          ),
      })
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
    (input: TArgs): Intent => {
      input.assertActive?.()
      return { ...input, nonce: nanoid(), original: origin.begin().token }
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

export function useForwardMessages() {
  return useSignedTargetMessageMutation<ForwardMessagesArgs, ForwardMessagesResult>(
    ["community", "forward-messages"],
    ({ sourceChannelId, messageIds, targetChannelId, comment }, { run }) =>
      run(({ signedOptions, nonce }) =>
        webSdk.messages.forward<ForwardMessagesResult>(
          {
            sourceChannelId,
            messageIds,
            targetChannelId,
            ...(comment?.trim() ? { comment: comment.trim() } : {}),
            nonce,
          },
          signedOptions,
        ),
      ),
  )
}
