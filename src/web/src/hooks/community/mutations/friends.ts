"use client"
import { completeCommunityPublication } from "@/lib/community-db/sync"

import { useQueryClient } from "@tanstack/react-query"
import { useCommunityCommandMutation } from "../use-community-command-mutation"
import { beginCommunityCommandRevision, captureCommunityLiveSnapshotToken } from "@/lib/community-db/sync"
import { reconcileAccountAttention } from "../use-account-attention"
import { useCommunityMutationOrigin } from "../community-origin"
import { communityKeys } from "@/lib/query-keys"
import { applyCommunityDmBlockAccess, publishCommunityFriendBlock, publishCommunityFriendDecision, removeSettledCommunityFriendCommands } from "@/lib/community-db/sync"
import { reconcileNonServerFriendBotVisibility } from "@/lib/community/bots/bot-cache-lifecycle"
import { webSdk } from "@/lib/alook-sdk"
import type { ApiRequestOptions } from "@/lib/api/client"
import { isAbortError } from "@/lib/errors"

export type SendFriendRequestArgs = { username?: string; userId?: string }
export type FriendActionArgs = { friendshipId: string }
export type CancelBotFriendRequestArgs = { requestId: string }
export type OwnerDecisionArgs = { friendshipId: string; decision: "approve" | "deny" }
export type BlockUserArgs = { userId: string }
type Command = {
  send: (options: ApiRequestOptions) => Promise<void>
  friendshipId?: string
  decision?: "accept" | "reject" | "remove"
  userId?: string
  blocked?: boolean
  removeOptimistically?: boolean
}

function useFriendCommand<Args extends object>(action: string, build: (args: Args) => Command) {
  const origin = useCommunityMutationOrigin(), queryClient = useQueryClient()
  return useCommunityCommandMutation<void, Error, Args>(origin, {
    mutationKey: action === "accept" || action === "reject" ? ["community", "friend-request", action] : ["community", "friends", action],
    gcTime: action === "accept" || action === "reject" ? Infinity : 0,
    onMutate: (args) => {
      origin.assert(args.original)
      const id = build(args).friendshipId
      if (id) removeSettledCommunityFriendCommands(queryClient, [id])
    },
    mutationFn: async (args) => {
      const command = build(args), original = args.original, registry = origin.registry
      origin.assert(original)
      await registry?.ready
      origin.assert(original)
      await Promise.all([registry!.collections.friendships.preload(), registry!.collections.attentionItems.preload()])
      await Promise.all([queryClient.cancelQueries({ queryKey: communityKeys.friends(), exact: true, predicate: (query) => args.resources.includes(query) }), queryClient.cancelQueries({ queryKey: communityKeys.accountAttention(), exact: true, predicate: (query) => args.resources.includes(query) })])
      origin.assert(original)
      const token = beginCommunityCommandRevision(queryClient, original)
      const persist = async () => {
        await origin.runWith(token, (options) => command.send(options))
        if (command.friendshipId && command.decision) await completeCommunityPublication(queryClient, () => publishCommunityFriendDecision(queryClient, command.friendshipId!, command.decision!, { token }))
        if (command.userId && command.blocked !== undefined) await completeCommunityPublication(queryClient, () => publishCommunityFriendBlock(queryClient, command.userId!, command.blocked!, { token }))
      }
      const targetUserId = command.userId
        ?? (command.friendshipId ? registry!.collections.friendships.get(command.friendshipId)?.userId : undefined)
      const transaction = registry!.dbClient.createTransaction({ autoCommit: false, mutationFn: persist })
      transaction.mutate(() => {
        const removeIds = Array.from(registry!.collections.friendships.values()).filter((row) => command.userId ? row.userId === command.userId && (command.blocked === true || row.kind === "blocked") : command.removeOptimistically && row.id === command.friendshipId).map((row) => row.id)
        if (removeIds.length) registry!.collections.friendships.delete(removeIds)
        const attentionIds = Array.from(registry!.collections.attentionItems.values()).filter((row) => row.kind === "friend_request" && (command.userId ? command.blocked === true && row.actorUserId === command.userId : command.removeOptimistically && row.sourceId === command.friendshipId)).map((row) => row.id)
        if (attentionIds.length) registry!.collections.attentionItems.delete(attentionIds)
      })
      try { if (transaction.mutations.length) await transaction.commit(); else await persist() } catch (error) { origin.assert(original); throw error }
      origin.assert(original)
      if (targetUserId) {
        if (command.decision === "remove" || command.blocked === true) {
          reconcileNonServerFriendBotVisibility(registry!, targetUserId, "hide")
        } else if (command.decision === "accept") {
          reconcileNonServerFriendBotVisibility(registry!, targetUserId, "restore")
        }
      }
    },
    onSuccess: (_data, args) => {
      if (action === "accept" || action === "reject") void reconcileAccountAttention(origin.registry!).catch(() => undefined)
      else void queryClient.invalidateQueries({ queryKey: communityKeys.accountAttention(), exact: true, predicate: (query) => args.resources.includes(query) }, { cancelRefetch: false }).catch(() => undefined)
    },
    onError: (_error, args) => {
      if ((action === "accept" || action === "reject") && captureCommunityLiveSnapshotToken(queryClient).canonicalRevision > args.original.canonicalRevision) void reconcileAccountAttention(origin.registry!).catch(() => undefined)
    },
    onSettled: async (_data, error, args) => {
      await queryClient.invalidateQueries({ queryKey: communityKeys.friends(), exact: true, predicate: (query) => args.resources.includes(query) }, { cancelRefetch: false })
      origin.assert(args.original)
      const id = build(args).friendshipId
      const row = id ? origin.registry!.collections.friendships.get(id) : undefined
      if (!error || isAbortError(error) || (row?.kind !== "incoming" && row?.kind !== "outgoing")) {
        for (const mutation of queryClient.getMutationCache().findAll({ mutationKey: ["community", "friend-request"], predicate: (entry) => entry.state.variables === args })) queryClient.getMutationCache().remove(mutation)
      }
      const command = build(args)
      if (!error && command.userId && command.blocked !== undefined) await completeCommunityPublication(origin.registry!, () => applyCommunityDmBlockAccess(origin.registry!, command.userId!, command.blocked!))
    },
  }, action === "block" ? (args) => origin.assertOwner(args.original) : undefined)
}

const decisionCmd = (friendshipId: string, decision: "accept" | "reject"): Command => ({
  send: (o) => decision === "accept" ? webSdk.friends.accept(friendshipId, o) : webSdk.friends.reject(friendshipId, o),
  friendshipId, decision,
})
const removeCmd = (friendshipId: string): Command => ({
  send: (o) => webSdk.friends.remove(friendshipId, o), friendshipId, decision: "remove", removeOptimistically: true,
})
const blockCmd = (userId: string, blocked: boolean): Command => ({
  send: (o) => blocked ? webSdk.users.block(userId, o) : webSdk.users.unblock(userId, o), userId, blocked,
})

export const useSendFriendRequest = () => useFriendCommand<SendFriendRequestArgs>(
  "send", ({ username, userId }) => ({ send: (o) => webSdk.friends.sendRequest({ username, userId }, o) }),
)
export const useAcceptFriendRequest = () =>
  useFriendCommand<FriendActionArgs>("accept", ({ friendshipId }) => decisionCmd(friendshipId, "accept"))
export const useRejectFriendRequest = () =>
  useFriendCommand<FriendActionArgs>("reject", ({ friendshipId }) => decisionCmd(friendshipId, "reject"))
export const useRemoveFriend = () =>
  useFriendCommand<FriendActionArgs>("remove", ({ friendshipId }) => removeCmd(friendshipId))
export const useCancelBotFriendRequest = () =>
  useFriendCommand<CancelBotFriendRequestArgs>("cancel", ({ requestId }) => removeCmd(requestId))
export const useOwnerDecision = () =>
  useFriendCommand<OwnerDecisionArgs>("owner-decision", ({ friendshipId, decision }) => ({
    send: (o) => webSdk.friends.ownerDecision(friendshipId, decision, o),
    friendshipId, ...(decision === "deny" ? { decision: "reject" as const } : {}),
  }))
export const useBlockUser = () => useFriendCommand<BlockUserArgs>("block", ({ userId }) => blockCmd(userId, true))
export const useUnblockUser = () => useFriendCommand<BlockUserArgs>("unblock", ({ userId }) => blockCmd(userId, false))
