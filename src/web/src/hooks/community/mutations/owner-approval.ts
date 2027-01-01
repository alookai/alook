"use client"

import { useQueryClient, type Query, type QueryClient } from "@tanstack/react-query"
import { completeCommunityPublication, publishCommunityMessageFields } from "@/lib/community-db/sync"
import { useCommunityMutationOrigin } from "../community-origin"
import { useCommunityCommandMutation, type CommunityCommandArgs } from "../use-community-command-mutation"

export type OwnerApprovalDecisionBaseInput = { requestId: string; messageId: string; decision: "approve" | "decline" }
type MessageFields = Parameters<typeof publishCommunityMessageFields>[2]
type Origin = ReturnType<typeof useCommunityMutationOrigin>

export function useOwnerApprovalDecision<TInput extends OwnerApprovalDecisionBaseInput, TResponse>(config: {
  mutationKey: readonly unknown[]
  decide: (
    args: CommunityCommandArgs<TInput>,
    ctx: { client: QueryClient; origin: Origin },
  ) => Promise<{ response: TResponse; requestId: string; status: string; fields: MessageFields }>
  onApproved?: (response: TResponse, ctx: { client: QueryClient; resources: Query[] }) => void
}) {
  const origin = useCommunityMutationOrigin()
  const client = useQueryClient()
  return useCommunityCommandMutation<TResponse, Error, TInput>(origin, {
    mutationKey: [...config.mutationKey],
    retry: false,
    mutationFn: async (args) => {
      const { response, requestId, status, fields } = await config.decide(args, { client, origin })
      if (requestId !== args.requestId) {
        throw new Error("The request changed. Reload this conversation before trying again.")
      }
      origin.assert(args.original)
      await completeCommunityPublication(client, () =>
        publishCommunityMessageFields(client, args.messageId, fields, { token: args.original }),
      )
      origin.assert(args.original)
      if (status === "approved") config.onApproved?.(response, { client, resources: args.resources })
      return response
    },
  })
}
