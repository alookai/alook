"use client"
import { completeCommunityPublication } from "@/lib/community-db/sync"
import { useRef } from "react"
import { measureAnalyticsOperation } from "@/lib/analytics-foundation"

import { useCommunityCommandMutation, type CommunityCommandArgs } from "../use-community-command-mutation"
import { beginCommunityCommandRevision } from "@/lib/community-db/sync"
import { useCommunityMutationOrigin } from "../community-origin"
import { useQueryClient } from "@tanstack/react-query"
import { nanoid } from "nanoid"
import { apiFetch } from "@/lib/api/client"
import { communityRequestOptions } from "@/lib/community/account-cache-lifecycle"
import {
  retireCommunityChannelReading, publishCommunityChannelPatch, publishCommunityChannelFields, publishCommunityCategoryFields,
  publishCommunityCreatedChannel, publishCommunityCreatedCategory, publishCommunityDeletedCategory,
  type CommunityFreshQueryProof,
} from "@/lib/community-db/sync"
import { communityKeys } from "@/lib/query-keys"
import { isAbortError } from "@/lib/errors"
import type { ChannelRow, CategoryRow } from "@/lib/community-db/schema"
import { UNCATEGORIZED_CATEGORY_ID, CommunityChannelResourceSchema, CommunityCategoryResourceSchema, type CommunityCategoryResource, type CommunityChannelResource, type ChannelBotDefaultPermission, type ChannelCategoryMove, type ChannelDefaultNotificationLevel, type ChannelPostingPolicy, type ChannelType } from "@alook/shared"
import { patchCachedAdminChannel } from "../use-server-admin-channels"

// Prefix marks an optimistic row so every consumer can tell it from a real
// `ch_…` id without a separate flag, and guarantees it never collides with one.
const tempChannelId = () => `tmp_ch_${nanoid()}`

// A create can name the uncategorized target three ways: `null`, `""` (the
// sidebar's fallback when no synthetic bucket exists yet), or the synthetic
// bucket id itself (once one does). All mean "top level".
const isUncategorizedTarget = (categoryId: string | null) =>
  !categoryId || categoryId === UNCATEGORIZED_CATEGORY_ID

function invalidateChannelRefDirectory(queryClient: ReturnType<typeof useQueryClient>, args: CommunityCommandArgs<object>) {
  void queryClient.invalidateQueries({
    queryKey: communityKeys.channelRefDirectory(),
    exact: true, predicate: (query) => args.resources.includes(query),
  })
}

export type CreateChannelArgs = {
  serverId: string
  categoryId: string | null
  name: string
  type: ChannelType
  postingPolicy?: ChannelPostingPolicy
  botDefaultPermission?: ChannelBotDefaultPermission
  defaultNotificationLevel?: ChannelDefaultNotificationLevel | null
}
export type CreateChannelResult = { channel: CommunityChannelResource }

async function persistTreeChange<T>(
  origin: ReturnType<typeof useCommunityMutationOrigin>,
  queryClient: ReturnType<typeof useQueryClient>,
  args: CommunityCommandArgs<{ serverId: string | null; parentChannelId?: string | null }>,
  optimistic: (registry: NonNullable<typeof origin.registry>) => void,
  persist: (proof: CommunityFreshQueryProof, options: ReturnType<typeof communityRequestOptions>) => Promise<T>,
): Promise<T> {
  const original = args.original, registry = origin.registry
  origin.assert(original)
  const serverId = args.serverId
  await registry?.ready
  origin.assert(original)
  await registry!.preload()
  origin.assert(original)
  await Promise.all([
    ...(serverId !== null
      ? [queryClient.cancelQueries({
          queryKey: communityKeys.server(serverId),
          exact: true,
          predicate: (query) => args.resources.includes(query),
        })]
      : args.parentChannelId
        ? [queryClient.cancelQueries({
            queryKey: communityKeys.threads(args.parentChannelId),
            exact: true,
            predicate: (query) => args.resources.includes(query),
          })]
        : []),
    queryClient.cancelQueries({
      queryKey: communityKeys.channelRefDirectory(),
      exact: true,
      predicate: (query) => args.resources.includes(query),
    }),
  ])
  origin.assert(original)
  const token = beginCommunityCommandRevision(queryClient, original)
  let result!: T
  const transaction = registry!.dbClient.createTransaction({ mutationFn: async () => {
    try {
      result = await persist({ token, signal: undefined }, communityRequestOptions(queryClient, token, undefined, () => origin.assert(original)))
    } catch (error) { origin.assert(original); throw error }
  } })
  transaction.mutate(() => optimistic(registry!))
  try { await transaction.when("settled") } catch (error) { origin.assert(original); throw error }
  return result
}

function settleTree(
  origin: ReturnType<typeof useCommunityMutationOrigin>,
  queryClient: ReturnType<typeof useQueryClient>,
  args: CommunityCommandArgs<{ serverId: string | null; parentChannelId?: string | null }>,
  error: unknown,
) {
  if (isAbortError(error) || !origin.registry?.runtime.lifecycle.get().active) return
  if (args.serverId) {
    void queryClient.invalidateQueries({ queryKey: communityKeys.server(args.serverId), exact: true, predicate: (query) => args.resources.includes(query) })
    invalidateChannelRefDirectory(queryClient, args)
  } else if (args.parentChannelId) {
    void queryClient.invalidateQueries({ queryKey: communityKeys.threads(args.parentChannelId), exact: true })
    void queryClient.invalidateQueries({ queryKey: communityKeys.dms(), exact: true })
  }
}

export function useCreateChannel() {
  const origin = useCommunityMutationOrigin(), queryClient = useQueryClient()
  return useCommunityCommandMutation<CreateChannelResult, Error, CreateChannelArgs>(origin, {
    scope: { id: "community-tree-commands" },
    mutationFn: async (args) => {
      const id = tempChannelId()
      const categoryId = isUncategorizedTarget(args.categoryId) ? null : args.categoryId
      let pending!: ChannelRow
      return persistTreeChange(origin, queryClient, args, (db) => {
        const rows = [...db.collections.channels.values()].filter((row) => row.serverId === args.serverId && row.categoryId === categoryId)
        const position = Math.max(-1, ...rows.map((row) => row.position)) + 1
        pending = { id, serverId: args.serverId, categoryId, name: args.name.trim(), type: args.type, topic: "", createdAt: new Date().toISOString(), messageCount: 0,
          parentChannelId: null, parentMessageId: null, creatorId: db.accountId,
          postingPolicy: args.postingPolicy ?? "everyone",
          botDefaultPermission: args.botDefaultPermission ?? "write",
          ...(args.defaultNotificationLevel !== undefined ? { defaultNotificationLevel: args.defaultNotificationLevel } : {}),
          position, archived: false, muted: false, tags: [], pending: true, lastMessageAt: null }
        db.collections.channels.insert(pending)
      }, async (proof, options) => {
        const result = await apiFetch<CreateChannelResult>("/api/community/channels", {
          method: "POST",
          body: JSON.stringify({
            type: args.type,
            serverId: args.serverId,
            categoryId,
            name: args.name,
            ...(args.postingPolicy ? { postingPolicy: args.postingPolicy } : {}),
            ...(args.botDefaultPermission ? { botDefaultPermission: args.botDefaultPermission } : {}),
            ...(args.defaultNotificationLevel !== undefined ? { defaultNotificationLevel: args.defaultNotificationLevel } : {}),
          }),
          ...options,
        })
        origin.assert(proof.token)
        const channel = CommunityChannelResourceSchema.parse(result.channel)
        if (channel.serverId !== args.serverId || channel.type !== args.type || channel.categoryId !== categoryId) throw new Error("Created channel scope mismatch")
        await completeCommunityPublication(queryClient, () => publishCommunityCreatedChannel(queryClient, { ...channel, pending: false }, proof))
        return result
      })
    },
    onSettled: (_data, error, args) => settleTree(origin, queryClient, args, error),
  })
}

export type RenameChannelArgs = {
  serverId: string | null
  channelId: string
  name?: string
  postingPolicy?: ChannelPostingPolicy
  botDefaultPermission?: ChannelBotDefaultPermission
  defaultNotificationLevel?: ChannelDefaultNotificationLevel | null
}
export type RenameChannelResult = {
  id: string
  name: string
  postingPolicy?: ChannelPostingPolicy
  botDefaultPermission?: ChannelBotDefaultPermission
  defaultNotificationLevel?: ChannelDefaultNotificationLevel | null
}

export function useRenameChannel() {
  const origin = useCommunityMutationOrigin()
  const queryClient = useQueryClient()
  return useCommunityCommandMutation<RenameChannelResult, Error, RenameChannelArgs>(origin, {
    scope: { id: "community-tree-commands" },
    mutationFn: async (args) => {
      const original = args.original
      origin.assert(original)
      const registry = origin.registry
      await registry?.ready
      origin.assert(original)
      await Promise.all([
        ...(args.serverId
          ? [queryClient.cancelQueries({ queryKey: communityKeys.server(args.serverId), exact: true, predicate: (query) => args.resources.includes(query) })]
          : []),
        queryClient.cancelQueries({ queryKey: communityKeys.channelRefDirectory(), exact: true, predicate: (query) => args.resources.includes(query) }),
      ])
      origin.assert(original)
      const token = beginCommunityCommandRevision(queryClient, original)
      const payload: Record<string, unknown> = {}
      if (args.name !== undefined) payload.name = args.name
      if (args.postingPolicy !== undefined) payload.postingPolicy = args.postingPolicy
      if (args.botDefaultPermission !== undefined) payload.botDefaultPermission = args.botDefaultPermission
      if (args.defaultNotificationLevel !== undefined) payload.defaultNotificationLevel = args.defaultNotificationLevel
      const persist = async () => {
        try {
          const result = await apiFetch<RenameChannelResult>(`/api/community/channels/${args.channelId}`, {
            method: "PATCH",
            body: JSON.stringify(payload),
            ...communityRequestOptions(queryClient, token, undefined, () => origin.assert(original)),
          })
          origin.assert(original)
          const confirmedDefaultNotif = result.defaultNotificationLevel !== undefined
            ? result.defaultNotificationLevel
            : args.defaultNotificationLevel
          await completeCommunityPublication(
            queryClient,
            () => publishCommunityChannelPatch(
              queryClient,
              args.channelId,
              (row) => ({
                ...row,
                ...(result.name !== undefined ? { name: result.name } : {}),
                ...(result.postingPolicy !== undefined ? { postingPolicy: result.postingPolicy } : {}),
                ...(result.botDefaultPermission !== undefined ? { botDefaultPermission: result.botDefaultPermission } : {}),
                ...(confirmedDefaultNotif !== undefined ? { defaultNotificationLevel: confirmedDefaultNotif } : {}),
              }),
              { token, signal: undefined },
            ),
          )
          if (args.serverId && (result.name !== undefined || confirmedDefaultNotif !== undefined)) {
            patchCachedAdminChannel(queryClient, args.serverId, args.channelId, {
              ...(result.name !== undefined ? { name: result.name } : {}),
              ...(confirmedDefaultNotif !== undefined ? { defaultNotificationLevel: confirmedDefaultNotif } : {}),
            })
          }
          if (args.postingPolicy !== undefined || args.botDefaultPermission !== undefined) {
            void queryClient.invalidateQueries({
              queryKey: communityKeys.channelPermissions(args.channelId),
              exact: true,
            })
          }
          return result
        } catch (error) {
          origin.assert(original)
          throw error
        }
      }
      if (!registry!.collections.channels.has(args.channelId)) return persist()
      let result: RenameChannelResult | undefined
      const transaction = registry!.dbClient.createTransaction({ mutationFn: async () => { result = await persist() } })
      transaction.mutate(() => registry!.collections.channels.update(args.channelId, (row) => {
        if (args.name !== undefined) row.name = args.name.trim()
        if (args.postingPolicy !== undefined) row.postingPolicy = args.postingPolicy
        if (args.botDefaultPermission !== undefined) row.botDefaultPermission = args.botDefaultPermission
        if (args.defaultNotificationLevel !== undefined) row.defaultNotificationLevel = args.defaultNotificationLevel
      }))
      if (transaction.mutations.length === 0) return persist()
      try {
        await transaction.when("settled")
      } catch (error) {
        origin.assert(original)
        throw error
      }
      return result!
    },
    onSettled: (_data, error, args) => settleTree(origin, queryClient, args, error),
  })
}

export type DeleteChannelArgs = { serverId: string | null; channelId: string; parentChannelId?: string | null }

export function useDeleteChannel() {
  const origin = useCommunityMutationOrigin(), queryClient = useQueryClient()
  const settledTokens = useRef(new WeakSet<object>())
  const settleOnce = (args: CommunityCommandArgs<DeleteChannelArgs>, error: unknown) => {
    if (settledTokens.current.has(args.original)) return
    settledTokens.current.add(args.original)
    settleTree(origin, queryClient, args, error)
  }
  return useCommunityCommandMutation<void, Error, DeleteChannelArgs>(origin, {
    scope: { id: "community-tree-commands" },
    mutationFn: (args) => persistTreeChange(origin, queryClient, args, (db) => {
      if (db.collections.channels.has(args.channelId)) db.collections.channels.delete(args.channelId)
    }, async (proof, options) => {
      await measureAnalyticsOperation(
        "channel.delete",
        () => apiFetch(`/api/community/channels/${args.channelId}`, { method: "DELETE", ...options }),
        { surface: args.serverId === null ? "dm_sidechat" : "server_channel" },
      )
      origin.assert(proof.token)
      await completeCommunityPublication(
        origin.registry!,
        () => retireCommunityChannelReading(origin.registry!, args.channelId, {
          reason: "resource-deleted",
          serverId: args.serverId,
        }),
      )
      if (args.serverId === null && args.parentChannelId) settleOnce(args, null)
    }),
    onSettled: (_data, error, args) => settleOnce(args, error),
  })
}

export type CreateCategoryArgs = {
  serverId: string
  name: string
  private?: boolean
}
export type CreateCategoryResult = { category: CommunityCategoryResource }

const tempCategoryId = () => `tmp_cat_${nanoid()}`

export function useCreateCategory() {
  const origin = useCommunityMutationOrigin(), queryClient = useQueryClient()
  return useCommunityCommandMutation<CreateCategoryResult, Error, CreateCategoryArgs>(origin, {
    scope: { id: "community-tree-commands" },
    mutationFn: async (args) => {
      const id = tempCategoryId()
      let pending!: CategoryRow
      return persistTreeChange(origin, queryClient, args, (db) => {
        const rows = [...db.collections.categories.values()].filter((row) => row.serverId === args.serverId)
        const position = Math.max(-1, ...rows.map((row) => row.position)) + 1
        pending = { id, serverId: args.serverId, name: args.name.trim(), position, private: args.private === true, creatorId: db.accountId, pending: true }
        db.collections.categories.insert(pending)
      }, async (proof, options) => {
        const result = await apiFetch<CreateCategoryResult>(`/api/community/servers/${args.serverId}/categories`, { method: "POST", body: JSON.stringify({ name: args.name, private: args.private }), ...options })
        origin.assert(proof.token)
        const category = CommunityCategoryResourceSchema.parse(result.category)
        if (category.serverId !== args.serverId) throw new Error("Created category scope mismatch")
        await completeCommunityPublication(queryClient, () => publishCommunityCreatedCategory(queryClient, { ...category, pending: false }, proof))
        return result
      })
    },
    onSettled: (_data, error, args) => settleTree(origin, queryClient, args, error),
  })
}

// Category privacy is immutable after creation, so this only renames.
export type UpdateCategoryArgs = {
  serverId: string
  categoryId: string
  name?: string
}

export function useUpdateCategory() {
  const origin = useCommunityMutationOrigin(), queryClient = useQueryClient()
  return useCommunityCommandMutation<void, Error, UpdateCategoryArgs>(origin, {
    scope: { id: "community-tree-commands" },
    mutationFn: (args) => persistTreeChange(origin, queryClient, args, (db) => {
      if (args.name !== undefined && db.collections.categories.has(args.categoryId)) db.collections.categories.update(args.categoryId, (row) => { row.name = args.name!.trim() })
    }, async (proof, options) => {
      const result = await apiFetch<{ name?: string }>(`/api/community/servers/${args.serverId}/categories/${args.categoryId}`, { method: "PATCH", body: JSON.stringify({ name: args.name }), ...options })
      origin.assert(proof.token)
      if (args.name !== undefined) await completeCommunityPublication(queryClient, () => publishCommunityCategoryFields(queryClient, args.categoryId, { name: result?.name ?? args.name!.trim() }, proof))
    }),
    onSettled: (_data, error, args) => settleTree(origin, queryClient, args, error),
  })
}

export type DeleteCategoryArgs = { serverId: string; categoryId: string }

export function useDeleteCategory() {
  const origin = useCommunityMutationOrigin(), queryClient = useQueryClient()
  return useCommunityCommandMutation<void, Error, DeleteCategoryArgs>(origin, {
    scope: { id: "community-tree-commands" },
    mutationFn: (args) => persistTreeChange(origin, queryClient, args, (db) => {
      if (db.collections.categories.has(args.categoryId)) db.collections.categories.delete(args.categoryId)
    }, async (proof, options) => {
      await apiFetch(`/api/community/servers/${args.serverId}/categories/${args.categoryId}`, { method: "DELETE", ...options })
      origin.assert(proof.token)
      await completeCommunityPublication(queryClient, () => publishCommunityDeletedCategory(queryClient, args.categoryId, proof))
    }),
    onSettled: (_data, error, args) => settleTree(origin, queryClient, args, error),
  })
}

export type ReorderCategoriesArgs = { serverId: string; categoryIds: string[] }

export function useReorderCategories() {
  const origin = useCommunityMutationOrigin(), queryClient = useQueryClient()
  return useCommunityCommandMutation<void, Error, ReorderCategoriesArgs>(origin, {
    scope: { id: "community-tree-commands" },
    mutationFn: (args) => persistTreeChange(origin, queryClient, args, (db) => {
      args.categoryIds.forEach((id, position) => { if (db.collections.categories.get(id)?.serverId === args.serverId) db.collections.categories.update(id, (row) => { row.position = position }) })
    }, async (proof, options) => {
      await apiFetch(`/api/community/servers/${args.serverId}/categories/reorder`, { method: "PATCH", body: JSON.stringify({ categoryIds: args.categoryIds }), ...options })
      origin.assert(proof.token)
      await completeCommunityPublication(queryClient, () => {
        args.categoryIds.forEach((id, position) => publishCommunityCategoryFields(queryClient, id, { position }, proof))
      })
    }),
    onSettled: (_data, error, args) => settleTree(origin, queryClient, args, error),
  })
}

export type ReorderChannelsArgs = { serverId: string; channelIds: string[]; move?: ChannelCategoryMove }

export function useReorderChannels() {
  const origin = useCommunityMutationOrigin(), queryClient = useQueryClient()
  return useCommunityCommandMutation<void, Error, ReorderChannelsArgs>(origin, {
    scope: { id: "community-tree-commands" },
    mutationFn: (args) => persistTreeChange(origin, queryClient, args, (db) => {
      args.channelIds.forEach((id, position) => { if (db.collections.channels.get(id)?.serverId === args.serverId) db.collections.channels.update(id, (row) => { row.position = position; if (args.move?.channelId === id) row.categoryId = args.move.categoryId }) })
    }, async (proof, options) => {
      await apiFetch(`/api/community/servers/${args.serverId}/channels/reorder`, { method: "PATCH", body: JSON.stringify({ channelIds: args.channelIds, ...(args.move ? { move: args.move } : {}) }), ...options })
      origin.assert(proof.token)
      await completeCommunityPublication(queryClient, () => {
        args.channelIds.forEach((id, position) => publishCommunityChannelFields(queryClient, id, { position, ...(args.move?.channelId === id ? { categoryId: args.move.categoryId } : {}) }, proof))
      })
    }),
    onSettled: (_data, error, args) => settleTree(origin, queryClient, args, error),
  })
}
