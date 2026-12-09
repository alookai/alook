"use client"
import { type OwnerServerDeleteRouteToken } from "@/stores/community/server-eject-store"
import { completeCommunityPublication } from "@/lib/community-db/sync"

import { communityCommandInput, useCommunityCommandMutation, type CommunityCommandArgs } from "../use-community-command-mutation"
import { useCallback } from "react"
import { beginCommunityCommandRevision } from "@/lib/community-db/sync"
import { useCommunityMutationOrigin } from "../community-origin"
import { communityServerRetirementKey } from "@/lib/community-db/message-access-scope"
import { useQueryClient } from "@tanstack/react-query"
import { apiFetch } from "@/lib/api/client"
import { communityKeys } from "@/lib/query-keys"
import { isAbortError } from "@/lib/errors"
import { communityRequestOptions } from "@/lib/community/account-cache-lifecycle"
import {
  publishCommunityMemberRole,
  publishCommunityServerFields,
  publishCommunityServerMembershipRemoval,
  type CommunityLiveSnapshotToken,
} from "@/lib/community-db/sync"
import { serverMembershipKey } from "@/lib/community-db/schema"
import type { ServerDefaultNotificationLevel, ServerPolicyScope } from "@alook/shared"
import {
  evictServerChannelScopes,
  flushOwnerServerDeleteAfterSuccess,
} from "@/lib/community/ws/scope-eviction"
import { beginOwnerServerDelete, cancelOwnerServerDelete, commitOwnerServerDelete } from "@/lib/community/channels/eject-server"

export type CreateServerArgs = { name: string }
export type CreateServerResult = { server: { id: string } }

export function useCreateServer() {
  const origin = useCommunityMutationOrigin()
  const queryClient = useQueryClient()
  return useCommunityCommandMutation<CreateServerResult, Error, CreateServerArgs>(origin, {
    mutationFn: async ({ name, original }) => {
      return origin.request<CreateServerResult>(original, "/api/community/servers", {
        method: "POST",
        body: JSON.stringify({ name }),
      })
    },
    onSuccess: (_data, args) => {

      void queryClient.invalidateQueries({ queryKey: communityKeys.servers(), predicate: (query) => args.resources.includes(query) })
    },
  })
}

export type JoinServerArgs = { inviteCode: string }
export type JoinServerResult = { serverId: string }

export function useJoinServer() {
  const origin = useCommunityMutationOrigin()
  const queryClient = useQueryClient()
  return useCommunityCommandMutation<JoinServerResult, Error, JoinServerArgs>(origin, {
    mutationFn: async ({ inviteCode, original }) => {
      let token = inviteCode.trim()
      try {
        const url = new URL(token)
        const segments = url.pathname.split("/").filter(Boolean)
        const inviteIdx = segments.indexOf("invite")
        if (inviteIdx !== -1 && segments[inviteIdx + 1]) {
          token = segments[inviteIdx + 1]
        }
      } catch {
        // Not a URL — raw token.
      }
      return origin.request<JoinServerResult>(
        original, `/api/community/invites/${token}/join`,
        { method: "POST" },
      )
    },
    onSuccess: (_data, args) => {
      void queryClient.invalidateQueries({ queryKey: communityKeys.servers(), predicate: (query) => args.resources.includes(query) })
    },
  })
}

export type LeaveServerArgs = { serverId: string }
type DeleteServerArgs = LeaveServerArgs & { isUiCurrent?: () => boolean }
type DeleteServerCallbacks = {
  routeToken?: OwnerServerDeleteRouteToken
  onSuccess?: (
    args: DeleteServerArgs,
    result: { needsNavigation: boolean },
  ) => void
  onError?: (error: Error, args: DeleteServerArgs) => void
}

function mutateViewerMembership(registry: NonNullable<ReturnType<typeof useCommunityMutationOrigin>["registry"]>, serverId: string) {
  for (const row of registry.collections.serverMemberships.values()) if (row.serverId === serverId && row.viewer && row.userId === registry.accountId) registry.collections.serverMemberships.delete(row.id)
}

export function useLeaveServer() {
  const origin = useCommunityMutationOrigin(), queryClient = useQueryClient()
  const assertLeaveSuccess = useCallback((args: CommunityCommandArgs<LeaveServerArgs>) => origin.assertOwner(args.original), [origin])
  return useCommunityCommandMutation<void, Error, LeaveServerArgs, { proof: CommunityLiveSnapshotToken }>(origin, {
    scope: { id: "community-server-membership" },
    mutationKey: [...communityServerRetirementKey, "leave"],
    onMutate: async (args) => {
      const token = args.original
      await origin.registry?.ready
      origin.assert(token)
      return { proof: token }
    },
    mutationFn: async (args) => {
      const original = args.original, registry = origin.registry!
      origin.assert(original)
      await queryClient.cancelQueries({ queryKey: communityKeys.servers(), exact: true, predicate: (query) => args.resources.includes(query) })
      origin.assert(original)
      const token = beginCommunityCommandRevision(queryClient, original)
      const transaction = registry.dbClient.createTransaction({ mutationFn: async () => {
        try {
          await apiFetch(`/api/community/servers/${args.serverId}/leave`, { method: "POST", ...communityRequestOptions(queryClient, token, undefined, () => origin.assert(token)) })
          origin.assert(token)
          await completeCommunityPublication(queryClient, () => publishCommunityServerMembershipRemoval(queryClient, args.serverId, { token, signal: undefined }))
        } catch (error) { origin.assert(token); throw error }
      } })
      transaction.mutate(() => mutateViewerMembership(registry, args.serverId))
      try { await transaction.when("settled") } catch (error) { origin.assert(token); throw error }
    },
    onSuccess: (_data, args, context) => {
      origin.assert(context.proof)
      evictServerChannelScopes(queryClient, args.serverId)
      void queryClient.invalidateQueries({ queryKey: communityKeys.channelRefDirectory(), exact: true, predicate: (query) => args.resources.includes(query) })
    },
  }, assertLeaveSuccess)
}

export function useDeleteServer(callbacks: DeleteServerCallbacks) {
  const origin = useCommunityMutationOrigin(), queryClient = useQueryClient()
  return useCommunityCommandMutation<void, Error, DeleteServerArgs, { proof: CommunityLiveSnapshotToken } & DeleteServerCallbacks & { routeToken: OwnerServerDeleteRouteToken }>(origin, {
    scope: { id: "community-server-membership" },
    mutationKey: [...communityServerRetirementKey, "delete"],
    onMutate: async (args) => {
      const token = args.original
      await origin.registry?.ready
      origin.assert(token)
      const routeToken = callbacks.routeToken
      if (!routeToken) throw new DOMException("Missing committed server route", "AbortError")
      beginOwnerServerDelete(queryClient, args.serverId, routeToken)
      return { ...callbacks, routeToken, proof: token }
    },
    mutationFn: async (args) => {
      const original = args.original, registry = origin.registry!
      origin.assert(original)
      await queryClient.cancelQueries({ queryKey: communityKeys.servers(), exact: true, predicate: (query) => args.resources.includes(query) })
      origin.assert(original)
      const token = beginCommunityCommandRevision(queryClient, original)
      const transaction = registry.dbClient.createTransaction({ mutationFn: async () => {
        try {
          await apiFetch(`/api/community/servers/${args.serverId}`, { method: "DELETE", ...communityRequestOptions(queryClient, token, undefined, () => origin.assert(token)) })
          origin.assert(token)
          await completeCommunityPublication(queryClient, () => publishCommunityServerMembershipRemoval(queryClient, args.serverId, { token, signal: undefined }))
        } catch (error) { origin.assert(token); throw error }
      } })
      transaction.mutate(() => mutateViewerMembership(registry, args.serverId))
      try { await transaction.when("settled") } catch (error) { origin.assert(token); throw error }
    },
    onError: (error, args, context) => {
      if (!context) return
      cancelOwnerServerDelete(queryClient, args.serverId, context.routeToken)
      try { origin.assert(context.proof) } catch { return }
      context.onError?.(error, communityCommandInput(args))
    },
    onSuccess: (_data, args, context) => {
      origin.assert(context.proof)
      const ready = commitOwnerServerDelete(queryClient, args.serverId, context.routeToken)
      if (ready) flushOwnerServerDeleteAfterSuccess(queryClient, args.serverId)
      void queryClient.invalidateQueries({ queryKey: communityKeys.channelRefDirectory(), exact: true, predicate: (query) => args.resources.includes(query) })
      if (origin.registry?.authenticationView.get().active) context.onSuccess?.(communityCommandInput(args), { needsNavigation: !ready })
    },
  })
}

export type UpdateServerArgs = {
  serverId: string
  name?: string
  description?: string
  invitePolicy?: ServerPolicyScope
  privateChannelCreatePolicy?: ServerPolicyScope
  defaultNotificationLevel?: ServerDefaultNotificationLevel
  theme?: string | null
}

export function useUpdateServer() {
  const origin = useCommunityMutationOrigin()
  const queryClient = useQueryClient()
  return useCommunityCommandMutation<void, Error, UpdateServerArgs>(origin, {
    scope: { id: "community-server-fields" },
    mutationFn: async (args) => {
      const original = args.original, registry = origin.registry
      await registry?.ready
      origin.assert(original)
      await Promise.all([
        queryClient.cancelQueries({ queryKey: communityKeys.server(args.serverId), exact: true, predicate: (query) => args.resources.includes(query) }),
        queryClient.cancelQueries({ queryKey: communityKeys.servers(), exact: true, predicate: (query) => args.resources.includes(query) }),
      ])
      origin.assert(original)
      const token = beginCommunityCommandRevision(queryClient, original)
      const payload: Record<string, unknown> = {}
      if (args.name !== undefined) payload.name = args.name
      if (args.description !== undefined) payload.description = args.description
      if (args.invitePolicy !== undefined) payload.invitePolicy = args.invitePolicy
      if (args.privateChannelCreatePolicy !== undefined) payload.privateChannelCreatePolicy = args.privateChannelCreatePolicy
      if (args.defaultNotificationLevel !== undefined) payload.defaultNotificationLevel = args.defaultNotificationLevel
      if (args.theme !== undefined) payload.theme = args.theme
      const persist = async () => {
        try {
          const result = await apiFetch<{
            name?: string
            description?: string
            invitePolicy?: ServerPolicyScope
            privateChannelCreatePolicy?: ServerPolicyScope
            defaultNotificationLevel?: ServerDefaultNotificationLevel
            theme?: string | null
          }>(`/api/community/servers/${args.serverId}`, {
            method: "PATCH",
            body: JSON.stringify(payload),
            ...communityRequestOptions(queryClient, token, undefined, () => origin.assert(original)),
          })
          origin.assert(original)
          const confirmed = {
            ...(result.name !== undefined ? { name: result.name } : {}),
            ...(result.description !== undefined ? { description: result.description } : {}),
            ...(result.invitePolicy !== undefined ? { invitePolicy: result.invitePolicy } : {}),
            ...(result.privateChannelCreatePolicy !== undefined ? { privateChannelCreatePolicy: result.privateChannelCreatePolicy } : {}),
            ...(result.defaultNotificationLevel !== undefined ? { defaultNotificationLevel: result.defaultNotificationLevel } : {}),
            ...(result.theme !== undefined ? { theme: result.theme } : {}),
          }
          await completeCommunityPublication(queryClient, () => publishCommunityServerFields(queryClient, args.serverId, confirmed, { token, signal: undefined }))
        } catch (error) { origin.assert(original); throw error }
      }
      if (!registry!.collections.servers.has(args.serverId)) return persist()
      const transaction = registry!.dbClient.createTransaction({ mutationFn: persist })
      transaction.mutate(() => registry!.collections.servers.update(args.serverId, (row) => {
        if (args.name !== undefined) row.name = args.name.trim()
        if (args.description !== undefined) row.description = args.description
        if (args.invitePolicy !== undefined) row.invitePolicy = args.invitePolicy
        if (args.privateChannelCreatePolicy !== undefined) row.privateChannelCreatePolicy = args.privateChannelCreatePolicy
        if (args.defaultNotificationLevel !== undefined) row.defaultNotificationLevel = args.defaultNotificationLevel
        if (args.theme !== undefined) row.theme = args.theme
      }))
      try { await transaction.when("settled") } catch (error) { origin.assert(original); throw error }
    },
    onSettled: (_data, error, args) => {
      if (isAbortError(error) || !origin.registry?.runtime.lifecycle.get().active) return
      void queryClient.invalidateQueries({ queryKey: communityKeys.servers(), exact: true, predicate: (query) => args.resources.includes(query) })
      void queryClient.invalidateQueries({ queryKey: communityKeys.server(args.serverId), exact: true, predicate: (query) => args.resources.includes(query) })
      void queryClient.invalidateQueries({ queryKey: communityKeys.channelRefDirectory(), exact: true, predicate: (query) => args.resources.includes(query) })
    },
  })
}

export type TransferServerOwnershipArgs = {
  serverId: string
  targetUserId: string
}

export type TransferServerOwnershipResponse = {
  serverId: string
  ownerId: string
  oldOwnerMember: { id: string; userId: string; role: string }
  newOwnerMember: { id: string; userId: string; role: string }
}

export function useTransferServerOwnership() {
  const origin = useCommunityMutationOrigin()
  const queryClient = useQueryClient()
  return useCommunityCommandMutation<TransferServerOwnershipResponse, Error, TransferServerOwnershipArgs>(origin, {
    scope: { id: "community-server-fields" },
    mutationFn: async (args) => {
      const original = args.original, registry = origin.registry
      await registry?.ready
      origin.assert(original)
      const token = beginCommunityCommandRevision(queryClient, original)
      const result = await apiFetch<TransferServerOwnershipResponse>(
        `/api/community/servers/${args.serverId}/transfer-ownership`,
        {
          method: "POST",
          body: JSON.stringify({ targetUserId: args.targetUserId }),
          ...communityRequestOptions(queryClient, token, undefined, () => origin.assert(original)),
        },
      )
      origin.assert(original)
      await completeCommunityPublication(queryClient, () => {
        publishCommunityServerFields(
          queryClient,
          args.serverId,
          { ownerId: result.ownerId, isOwner: result.ownerId === registry?.accountId },
          { token, signal: undefined },
        )
        publishCommunityMemberRole(
          queryClient,
          serverMembershipKey(args.serverId, result.oldOwnerMember.userId),
          result.oldOwnerMember.id,
          result.oldOwnerMember.role,
          { token, signal: undefined },
        )
        publishCommunityMemberRole(
          queryClient,
          serverMembershipKey(args.serverId, result.newOwnerMember.userId),
          result.newOwnerMember.id,
          result.newOwnerMember.role,
          { token, signal: undefined },
        )
      })
      return result
    },
    onSettled: (_data, error, args) => {
      if (isAbortError(error) || !origin.registry?.runtime.lifecycle.get().active) return
      void queryClient.invalidateQueries({ queryKey: communityKeys.servers(), exact: true, predicate: (query) => args.resources.includes(query) })
      void queryClient.invalidateQueries({ queryKey: communityKeys.server(args.serverId), exact: true, predicate: (query) => args.resources.includes(query) })
      void queryClient.invalidateQueries({ queryKey: communityKeys.members(args.serverId), predicate: (query) => args.resources.includes(query) })
    },
  })
}

export type UploadServerIconArgs = { serverId: string; file: File }
export type UploadServerIconResult = { url: string }

export function useUploadServerIcon() {
  const origin = useCommunityMutationOrigin(), queryClient = useQueryClient()
  return useCommunityCommandMutation<UploadServerIconResult, Error, UploadServerIconArgs>(origin, {
    scope: { id: "community-server-fields" },
    mutationFn: async (args) => {
      const { serverId, file, original } = args
      origin.assert(original)
      await origin.registry?.ready
      origin.assert(original)
      const token = beginCommunityCommandRevision(queryClient, original)
      const formData = new FormData()
      formData.append("file", file)
      try {
        const result = await apiFetch<UploadServerIconResult>(`/api/community/servers/${serverId}/icon`, {
          method: "POST", body: formData,
          ...communityRequestOptions(queryClient, token, undefined, () => origin.assert(token)),
        })
        origin.assert(token)
        await completeCommunityPublication(queryClient, () => publishCommunityServerFields(queryClient, serverId, { icon: result.url }, { token, signal: undefined }))
        return result
      } catch (error) { origin.assert(token); throw error }
    },
    onSettled: (_data, error, args) => {
      if (isAbortError(error) || !origin.registry?.runtime.lifecycle.get().active) return
      void queryClient.invalidateQueries({ queryKey: communityKeys.servers(), exact: true, predicate: (query) => args.resources.includes(query) })
    },
  })
}
