"use client"

import type { AlookPostedMessage } from "@alook/sdk"
import type { ForwardTarget } from "@/hooks/community/use-forward-picker"
import { measureAnalyticsOperation } from "@/lib/analytics-foundation"
import { webSdk } from "@/lib/alook-sdk"
import { describePageType } from "@/lib/community/media/open-artifact"
import type { ActiveViewGuard } from "@/lib/community/messages/message-send-input"
import { withOwnerSign } from "@/lib/owner-auth/egress-stub"
import { useSignedTargetMessageMutation } from "./forward"

type SharePageToChatArgs = {
  pageId: string
  pageType?: string
  targetChannelId: string
  targetKind: ForwardTarget["kind"]
  note?: string
  assertActive?: ActiveViewGuard
}

export function useSharePageToChat() {
  return useSignedTargetMessageMutation<SharePageToChatArgs, AlookPostedMessage>(
    ["community", "share-page-to-chat"],
    ({ pageId, pageType, targetChannelId, targetKind, note }, { run }) => {
      const surface = describePageType(pageType).kind
      return measureAnalyticsOperation(
        "page.share_in_chat",
        () =>
          run(({ options, signSpec, nonce }) =>
            webSdk.messages.send(
              targetChannelId,
              { content: note?.trim() ?? "", page: { id: pageId }, nonce },
              withOwnerSign(options, signSpec),
            ),
          ),
        { surface, target: targetKind },
      )
    },
  )
}
