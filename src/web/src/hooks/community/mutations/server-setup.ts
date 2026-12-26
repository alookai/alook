"use client"

import { useQueryClient } from "@tanstack/react-query"
import { ServerSetupPayloadSchema, type ServerSetupPayload } from "@alook/shared"
import { completeCommunityPublication, publishCommunityMessageFields } from "@/lib/community-db/sync"
import { communityKeys } from "@/lib/query-keys"
import { webSdk } from "@/lib/alook-sdk"
import { useCommunityCommandMutation } from "../use-community-command-mutation"
import { useCommunityMutationOrigin } from "../community-origin"
import type { ApprovalDecisionInput } from "./bot-creation"

export function useServerSetupDecision() {
  const origin = useCommunityMutationOrigin()
  const client = useQueryClient()
  return useCommunityCommandMutation<{ serverSetup: ServerSetupPayload }, Error, ApprovalDecisionInput>(origin, {
    mutationKey: ["community", "server-setup", "decision"],
    retry: false,
    mutationFn: async ({ requestId, messageId, decision, original }) => {
      const data = await origin.runWith(
        original,
        (options) => webSdk.servers.decideSetupRequest<{ serverSetup: ServerSetupPayload }>(
          requestId,
          decision,
          options,
        ),
      )
      const serverSetup = ServerSetupPayloadSchema.parse(data.serverSetup)
      if (serverSetup.requestId !== requestId) {
        throw new Error("The request changed. Reload this conversation before trying again.")
      }
      origin.assert(original)
      await completeCommunityPublication(client, () =>
        publishCommunityMessageFields(client, messageId, { serverSetup }, { token: original }),
      )
      return { serverSetup }
    },
    onSuccess: ({ serverSetup }) => {
      if (serverSetup.status === "approved") {
        void client.invalidateQueries({ queryKey: communityKeys.servers(), exact: true }).catch(() => undefined)
      }
    },
  })
}
