"use client"

import { BotCreationPayloadSchema, type BotCreationPayload } from "@alook/shared"
import { webSdk } from "@/lib/alook-sdk"
import { withOwnerSign } from "@/lib/owner-auth/egress-stub"
import { invalidateBotSurfaces } from "../use-bots"
import { useOwnerApprovalDecision, type OwnerApprovalDecisionBaseInput } from "./owner-approval"

type ApprovalDecisionBot = {
  botId: string
  machineId: string
  name: string
  description?: string
  seedMemoryMd?: string
}

export type ApprovalDecisionInput = OwnerApprovalDecisionBaseInput & { bots?: readonly ApprovalDecisionBot[] }

export function useBotCreationDecision() {
  return useOwnerApprovalDecision<ApprovalDecisionInput, { botCreation: BotCreationPayload }>({
    mutationKey: ["community", "bot-creation", "decision"],
    decide: async ({ requestId, decision, bots, original }, { origin }) => {
      const spec = decision === "approve" && bots?.length ? { kind: "multi_bot_bind" as const, bots } : null
      const data = await origin.runWith(original, (options) =>
        webSdk.bots.decideCreationRequest(requestId, decision, withOwnerSign(options, spec)),
      )
      const botCreation = BotCreationPayloadSchema.parse(data.botCreation)
      return {
        response: { botCreation },
        requestId: botCreation.requestId,
        status: botCreation.status,
        fields: { botCreation },
      }
    },
    onApproved: (_, { client, resources }) =>
      invalidateBotSurfaces(
        client,
        undefined,
        resources.filter(
          ({ queryKey }) => queryKey[0] === "community" && ["bots", "friends", "dms"].includes(String(queryKey[1])),
        ),
      ),
  })
}
