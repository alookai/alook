"use client"

import { useQueryClient } from "@tanstack/react-query"
import { ServerSetupPayloadSchema, type ServerSetupPayload } from "@alook/shared"
import { completeCommunityPublication, publishCommunityMessageFields } from "@/lib/community-db/sync"
import { communityKeys } from "@/lib/query-keys"
import { useCommunityCommandMutation } from "../use-community-command-mutation"
import { useCommunityMutationOrigin } from "../community-origin"

type DecisionInput = {
  requestId: string
  messageId: string
  decision: "approve" | "decline"
}

export function useServerSetupDecision() {
  const origin = useCommunityMutationOrigin()
  const client = useQueryClient()
  return useCommunityCommandMutation<{ serverSetup: ServerSetupPayload }, Error, DecisionInput>(origin, {
    mutationKey: ["community", "server-setup", "decision"],
    retry: false,
    mutationFn: async ({ requestId, messageId, decision, original }) => {
      const data = await origin.request<{ serverSetup: ServerSetupPayload }>(
        original,
        `/api/community/servers/setup-requests/${encodeURIComponent(requestId)}`,
        { method: "PATCH", body: JSON.stringify({ decision }) },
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
