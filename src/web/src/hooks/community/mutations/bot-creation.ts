"use client"
import { completeCommunityPublication } from "@/lib/community-db/sync"

import { useQueryClient } from "@tanstack/react-query"
import { BotCreationPayloadSchema, type BotCreationPayload } from "@alook/shared"
import { useCommunityCommandMutation } from "../use-community-command-mutation"
import { useCommunityMutationOrigin } from "../community-origin"
import { webSdk } from "@/lib/alook-sdk"
import { withOwnerSign } from "@/lib/owner-auth/egress-stub"
import { publishCommunityMessageFields } from "@/lib/community-db/sync"
import { invalidateBotSurfaces } from "../use-bots"

type ApprovalDecisionBot = {
  botId: string
  machineId: string
  name: string
  description?: string
  seedMemoryMd?: string
}

export type ApprovalDecisionInput = {
  requestId: string
  messageId: string
  decision: "approve" | "decline"
  bots?: readonly ApprovalDecisionBot[]
}

export function useBotCreationDecision() {
  const origin = useCommunityMutationOrigin()
  const client = useQueryClient()
  return useCommunityCommandMutation<{ botCreation: BotCreationPayload }, Error, ApprovalDecisionInput>(origin, {
    mutationKey: ["community", "bot-creation", "decision"],
    retry: false,
    mutationFn: async ({ requestId, messageId, decision, bots, original }) => {
      const spec = decision === "approve" && bots && bots.length > 0
        ? { kind: "multi_bot_bind" as const, bots }
        : null
      const data = await origin.runWith(
        original,
        (options) => webSdk.bots.decideCreationRequest(requestId, decision, withOwnerSign(options, spec)),
      )
      const botCreation = BotCreationPayloadSchema.parse(data.botCreation)
      if (botCreation.requestId !== requestId) throw new Error("The request changed. Reload this conversation before trying again.")
      origin.assert(original)
      await completeCommunityPublication(client, () => publishCommunityMessageFields(client, messageId, { botCreation }, { token: original }))
      return { botCreation }
    },
    onSuccess: ({ botCreation }, { resources }) => {
      if (botCreation.status === "approved") invalidateBotSurfaces(client, undefined, resources.filter(({ queryKey }) => queryKey[0] === "community" && ["bots", "friends", "dms"].includes(String(queryKey[1]))))
    },
  })
}
