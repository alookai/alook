"use client"
import { completeCommunityPublication } from "@/lib/community-db/sync"
import type { ActiveViewGuard } from "@/lib/community/messages/message-send-input"

import { useMutation, useQueryClient, type Query } from "@tanstack/react-query"
import { useNativeMutationFacade } from "@/hooks/use-native-mutation-facade"
import { useCallback } from "react"
import type { CommunityRole } from "@alook/shared"
import { webSdk } from "@/lib/alook-sdk"
import { useCommunityMutationOrigin } from "../community-origin"
import { communityKeys } from "@/lib/query-keys"
import { beginCommunityCommandRevision, collectChannelScopeIds, publishCommunityMemberRole, publishCommunityMemberRemoval } from "@/lib/community-db/sync"
import { serverMembershipSchema } from "@/lib/community-db/schema"
import { patchMemberKickWindows } from "../use-server-members"
import {
  findServerChannelMemberQueries,
  invalidateChannelAddableMembersForServer,
  patchChannelMemberKickWindows,
} from "../use-channel-members"

export type SetMemberRoleArgs = { serverId: string; memberId: string; role: CommunityRole; assertActive?: ActiveViewGuard }
export type KickMemberArgs = { serverId: string; memberId: string; assertActive?: ActiveViewGuard }
export type BanMemberArgs = { serverId: string; memberId: string; userId: string; reason?: string; assertActive?: ActiveViewGuard }
export type UnbanMemberArgs = { serverId: string; userId: string; assertActive?: ActiveViewGuard }
type AddOwnedBotToServerArgs = { serverId: string; userId: string; assertActive?: ActiveViewGuard }

function useMemberCommand<TInput extends KickMemberArgs>(kind: "role" | "kick" | "ban") {
  const origin = useCommunityMutationOrigin(), queryClient = useQueryClient()
  type Intent = { kind: typeof kind; input: SetMemberRoleArgs | KickMemberArgs | BanMemberArgs; original: ReturnType<typeof origin.begin>["token"]; resources: Query[]; channelResources: Query[] }
  const native = useMutation({
    mutationKey: ["community", "member-command"], scope: { id: "community-member-command" }, gcTime: 0,
    mutationFn: async ({ kind, input, original, resources, channelResources }: Intent) => {
      origin.assert(original)
      input.assertActive?.()
      const registry = origin.registry!
      await registry.ready
      origin.assert(original)
      const isRemoval = kind === "kick" || kind === "ban"
      await Promise.all([
        registry.collections.serverMemberships.preload(),
        isRemoval ? registry.collections.channelMemberships.preload() : Promise.resolve(),
      ])
      origin.assert(original)
      const root = communityKeys.members(input.serverId)
      await queryClient.cancelQueries({ queryKey: root, predicate: (query) => resources.includes(query) })
      origin.assert(original)
      input.assertActive?.()
      const proof = beginCommunityCommandRevision(queryClient, original)
      const committed = () => queryClient.getQueryData<ReturnType<typeof serverMembershipSchema.parse>[]>(communityKeys.communityDbCollection(registry.scopeId, "serverMemberships")) ?? [...registry.collections.serverMemberships.values()]
      const row = committed().find((row) => row.serverId === input.serverId && row.memberId === input.memberId)
      const memberKey = row?.id
      const targetUserId = row?.userId ?? (kind === "ban" ? (input as BanMemberArgs).userId : undefined)
      const persist = async () => {
        const guard = { signal: input.assertActive?.signal, assertActive: input.assertActive }
        if (kind === "ban") {
          const banInput = input as BanMemberArgs
          const payload = {
            userId: banInput.userId,
            ...(banInput.reason?.trim() ? { reason: banInput.reason.trim() } : {}),
          }
          await origin.runWith(original, (o) => webSdk.servers.banMember(input.serverId, payload, o), guard)
        } else {
          await origin.runWith(
            original,
            (o) => kind === "role"
              ? webSdk.servers.updateMemberRole(input.serverId, input.memberId, (input as SetMemberRoleArgs).role, o)
              : webSdk.servers.removeMember(input.serverId, input.memberId, o),
            guard,
          )
        }
        origin.assert(original)
        if (kind === "role") {
          if (memberKey) await completeCommunityPublication(queryClient, () => publishCommunityMemberRole(queryClient, memberKey, input.memberId, (input as SetMemberRoleArgs).role, { token: proof, signal: input.assertActive?.signal }))
        } else {
          const current = memberKey ? committed().find((row) => row.id === memberKey) : undefined
          if (!memberKey || current?.memberId === input.memberId) {
            if (memberKey) await completeCommunityPublication(queryClient, () => publishCommunityMemberRemoval(queryClient, memberKey, input.memberId, { token: proof, signal: input.assertActive?.signal }))
            patchMemberKickWindows(queryClient, resources, input.memberId)
            patchChannelMemberKickWindows(queryClient, channelResources, input.memberId, targetUserId)
          }
        }
      }
      const invalidateOriginal = () => {
        try { origin.assert(original) } catch { return }
        for (const resource of [...resources, ...channelResources]) {
          if (queryClient.getQueryCache().find({ queryKey: resource.queryKey, exact: true }) === resource) void queryClient.invalidateQueries({ queryKey: resource.queryKey, exact: true }, { cancelRefetch: false })
        }
        if (isRemoval) {
          void queryClient.invalidateQueries(
            { queryKey: communityKeys.serverMyPreferences(input.serverId), exact: true },
            { cancelRefetch: false },
          )
          void queryClient.invalidateQueries(
            { queryKey: communityKeys.allServerMyPreferences(), exact: true },
            { cancelRefetch: false },
          )
        }
        if (kind === "ban") {
          void queryClient.invalidateQueries({ queryKey: communityKeys.bans(input.serverId), exact: true }, { cancelRefetch: false })
        }
      }
      try {
      if (memberKey && registry.collections.serverMemberships.get(memberKey)?.memberId === input.memberId) {
        const transaction = registry.dbClient.createTransaction({ mutationFn: persist })
        transaction.mutate(() => {
          if (kind === "role") registry.collections.serverMemberships.update(memberKey, (row) => { row.role = (input as SetMemberRoleArgs).role })
          else {
            registry.collections.serverMemberships.delete(memberKey)
            if (targetUserId) {
              const serverChannelIds = collectChannelScopeIds(queryClient, input.serverId)
              for (const channelRow of registry.collections.channelMemberships.values()) {
                if (channelRow.userId === targetUserId && serverChannelIds.has(channelRow.channelId)) {
                  registry.collections.channelMemberships.delete(channelRow.id)
                }
              }
            }
          }
        })
        try { await transaction.when("settled") } catch (error) { origin.assert(original); throw error }
      } else await persist()
      origin.assert(original)
      } finally { invalidateOriginal() }
    },
  })
  const capture = useCallback((input: TInput): Intent => {
    input.assertActive?.()
    return {
      kind,
      input,
      original: origin.begin().token,
      resources: queryClient.getQueryCache().findAll({ queryKey: communityKeys.members(input.serverId) }),
      channelResources: kind === "kick" || kind === "ban" ? findServerChannelMemberQueries(queryClient, input.serverId) : [],
    }
  }, [kind, origin, queryClient])
  const assertCurrent = useCallback((intent: Intent) => { origin.assert(intent.original); intent.input.assertActive?.() }, [origin])
  return useNativeMutationFacade(native, capture, assertCurrent, { projectInput: (intent) => intent.input as TInput })
}

export const useSetMemberRole = () => useMemberCommand<SetMemberRoleArgs>("role")
export const useKickMember = () => useMemberCommand<KickMemberArgs>("kick")
export const useBanMember = () => useMemberCommand<BanMemberArgs>("ban")

export function useUnbanMember() {
  const origin = useCommunityMutationOrigin(), queryClient = useQueryClient()
  type Intent = { input: UnbanMemberArgs; original: ReturnType<typeof origin.begin>["token"] }
  const native = useMutation({
    mutationKey: ["community", "member-unban"],
    scope: { id: "community-member-command" },
    gcTime: 0,
    mutationFn: async ({ input, original }: Intent) => {
      origin.assert(original)
      input.assertActive?.()
      await origin.runWith(
        original, (o) => webSdk.servers.unbanMember(input.serverId, input.userId, o),
        { signal: input.assertActive?.signal, assertActive: input.assertActive },
      )
      origin.assert(original)
      queryClient.setQueryData<{ serverId: string; bans: Array<{ userId: string }> }>(
        communityKeys.bans(input.serverId),
        (current) => (current ? { ...current, bans: current.bans.filter((row) => row.userId !== input.userId) } : current),
      )
      void queryClient.invalidateQueries({ queryKey: communityKeys.bans(input.serverId), exact: true }, { cancelRefetch: false })
    },
  })
  const capture = useCallback((input: UnbanMemberArgs): Intent => {
    input.assertActive?.()
    return { input, original: origin.begin().token }
  }, [origin])
  const assertCurrent = useCallback((intent: Intent) => {
    origin.assert(intent.original)
    intent.input.assertActive?.()
  }, [origin])
  return useNativeMutationFacade(native, capture, assertCurrent, { projectInput: (intent) => intent.input })
}

export function useAddOwnedBotToServer() {
  const origin = useCommunityMutationOrigin(), queryClient = useQueryClient()
  type Intent = { input: AddOwnedBotToServerArgs; original: ReturnType<typeof origin.begin>["token"] }
  const native = useMutation({
    mutationKey: ["community", "member-add-bot"],
    gcTime: 0,
    mutationFn: async ({ input, original }: Intent) => {
      origin.assert(original)
      input.assertActive?.()
      await origin.runWith(
        original, (o) => webSdk.servers.addMember(input.serverId, input.userId, o),
        { signal: input.assertActive?.signal, assertActive: input.assertActive },
      )
      origin.assert(original)
      void queryClient.invalidateQueries({ queryKey: communityKeys.invitableFriends(input.serverId) }, { cancelRefetch: false })
      void queryClient.invalidateQueries(
        { queryKey: communityKeys.serverMyPreferences(input.serverId), exact: true },
        { cancelRefetch: false },
      )
      void queryClient.invalidateQueries(
        { queryKey: communityKeys.allServerMyPreferences(), exact: true },
        { cancelRefetch: false },
      )
      void queryClient.invalidateQueries({ queryKey: communityKeys.botMemberships(input.userId) }, { cancelRefetch: false })
      invalidateChannelAddableMembersForServer(queryClient, input.serverId)
    },
  })
  const capture = useCallback((input: AddOwnedBotToServerArgs): Intent => {
    input.assertActive?.()
    return { input, original: origin.begin().token }
  }, [origin])
  const assertCurrent = useCallback((intent: Intent) => {
    origin.assert(intent.original)
    intent.input.assertActive?.()
  }, [origin])
  return useNativeMutationFacade(native, capture, assertCurrent, { projectInput: (intent) => intent.input })
}
