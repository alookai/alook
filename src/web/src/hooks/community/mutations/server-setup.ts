"use client"

import { ServerSetupPayloadSchema, type ServerSetupPayload } from "@alook/shared"
import { webSdk } from "@/lib/alook-sdk"
import { communityKeys } from "@/lib/query-keys"
import type { ApprovalDecisionInput } from "./bot-creation"
import { useOwnerApprovalDecision } from "./owner-approval"

export function useServerSetupDecision() {
  return useOwnerApprovalDecision<ApprovalDecisionInput, { serverSetup: ServerSetupPayload }>({
    mutationKey: ["community", "server-setup", "decision"],
    decide: async ({ requestId, decision, original }, { origin }) => {
      const data = await origin.runWith(original, (options) =>
        webSdk.servers.decideSetupRequest<{ serverSetup: ServerSetupPayload }>(requestId, decision, options),
      )
      const serverSetup = ServerSetupPayloadSchema.parse(data.serverSetup)
      return {
        response: { serverSetup },
        requestId: serverSetup.requestId,
        status: serverSetup.status,
        fields: { serverSetup },
      }
    },
    onApproved: (_, { client }) => {
      void client.invalidateQueries({ queryKey: communityKeys.servers(), exact: true }).catch(() => undefined)
    },
  })
}
