"use client"

import { useCallback } from "react"
import { nanoid } from "nanoid"
import { useMutation, useQueryClient } from "@tanstack/react-query"
import type { AlookPostedMessage } from "@alook/sdk"
import { useNativeMutationFacade } from "@/hooks/use-native-mutation-facade"
import type { ForwardTarget } from "@/hooks/community/use-forward-picker"
import { measureAnalyticsOperation } from "@/lib/analytics-foundation"
import { webSdk } from "@/lib/alook-sdk"
import { describePageType } from "@/lib/community/media/open-artifact"
import type { ActiveViewGuard } from "@/lib/community/messages/message-send-input"
import {
  preloadCanonicalMessageSignContext,
  resolveCanonicalMessageSignSpec,
} from "@/lib/community/messages/owner-message-sign-context"
import { withOwnerSign } from "@/lib/owner-auth/egress-stub"
import { captureFirstHumanMessage } from "@/lib/product-analytics"
import { communityKeys } from "@/lib/query-keys"
import { useCommunityMutationOrigin } from "../community-origin"
import { resolveMessageConversationType } from "./messages"

type SharePageToChatArgs = {
  pageId: string
  pageType?: string
  targetChannelId: string
  targetKind: ForwardTarget["kind"]
  note?: string
  assertActive?: ActiveViewGuard
}

export function useSharePageToChat() {
  const origin = useCommunityMutationOrigin()
  const queryClient = useQueryClient()
  type Intent = SharePageToChatArgs & {
    nonce: string
    original: ReturnType<typeof origin.begin>["token"]
  }

  const native = useMutation<AlookPostedMessage, Error, Intent>({
    mutationKey: ["community", "share-page-to-chat"],
    mutationFn: async ({
      pageId,
      pageType,
      targetChannelId,
      targetKind,
      note,
      nonce,
      original,
      assertActive,
    }) => {
      origin.assert(original)
      assertActive?.()
      await preloadCanonicalMessageSignContext(origin.registry)
      origin.assert(original)
      assertActive?.()
      const surface = describePageType(pageType).kind
      const signSpec = resolveCanonicalMessageSignSpec(origin.registry, targetChannelId, original.viewerId)
      const result = await measureAnalyticsOperation(
        "page.share_in_chat",
        () =>
          origin.runWith(
            original,
            (options) =>
              webSdk.messages.send(
                targetChannelId,
                { content: note?.trim() ?? "", page: { id: pageId }, nonce },
                withOwnerSign(options, signSpec),
              ),
            { signal: assertActive?.signal, assertActive },
          ),
        { surface, target: targetKind },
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
    (input: SharePageToChatArgs): Intent => {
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
