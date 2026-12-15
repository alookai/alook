"use client"

import { useCallback } from "react"
import { useMutation, useQueryClient } from "@tanstack/react-query"
import { apiFetch } from "@/lib/api/client"
import { communityKeys } from "@/lib/query-keys"
import { channelMembershipKey } from "@/lib/community-db/schema"
import { completeCommunityPublication, setCanonicalCommunityChannelMember } from "@/lib/community-db/sync"
import { communityRequestOptions } from "@/lib/community/account-cache-lifecycle"
import type { ActiveViewGuard } from "@/lib/community/messages/message-send-input"
import { useNativeMutationFacade } from "@/hooks/use-native-mutation-facade"
import { useCommunityMutationOrigin } from "./community-origin"
import { useChannelMemberCommand } from "./use-channel-members"
import { grantForumSidebarChild, removeForumSidebarProjectionExact } from "./use-forum-sidebar-threads"

export type LeaveSidebarThreadArgs = {
  channelId: string
  serverId: string
  userId: string
  assertActive?: ActiveViewGuard
}

export function useAddThreadParticipant(channelId: string, serverId?: string, viewerUserId?: string) {
  const client = useQueryClient()
  return useChannelMemberCommand(channelId, "add", { endpoint: "participants", relation: "notify", onConfirmed: async (userId, assertActive) => {
    if (serverId && userId === viewerUserId) await grantForumSidebarChild(client, serverId, channelId, assertActive)
  } })
}

export function useRemoveThreadParticipant(channelId: string, serverId?: string, viewerUserId?: string, forumSidebar = !!serverId) {
  const client = useQueryClient()
  return useChannelMemberCommand(channelId, "remove", { endpoint: "participants", relation: "notify", selfRemoveUserId: viewerUserId, onConfirmed: async (userId) => {
    if (userId !== viewerUserId) return
    if (serverId && forumSidebar) await completeCommunityPublication(client, () => removeForumSidebarProjectionExact(client, serverId, channelId))
  } })
}

export function useLeaveSidebarThread() {
  const origin = useCommunityMutationOrigin()
  const client = useQueryClient()
  type Intent = LeaveSidebarThreadArgs & {
    original: ReturnType<typeof origin.begin>["token"]
    resources: ReturnType<ReturnType<typeof client.getQueryCache>["findAll"]>
  }
  const native = useMutation({
    mutationKey: ["community", "sidebar-thread-leave"],
    mutationFn: async ({ channelId, serverId, userId, original, resources, assertActive }: Intent) => {
      const assertPostSelf = Object.assign(
        () => { origin.assertOwner(original); assertActive?.() },
        { signal: assertActive?.signal },
      )
      origin.assert(original)
      assertActive?.()
      const registry = origin.registry!
      await registry.ready
      assertPostSelf()
      await registry.collections.channelMemberships.preload()
      assertPostSelf()
      const membershipId = channelMembershipKey(channelId, userId, "notify")
      const memberships = registry.collections.channelMemberships
      const channels = registry.collections.channels
      const path = `/api/community/channels/${encodeURIComponent(channelId)}/participants/${encodeURIComponent(userId)}`
      const persist = async () => {
        const ownerController = new AbortController()
        const subscription = registry.runtime.lifecycle.subscribe(() => {
          try { origin.assertOwner(original) } catch { ownerController.abort() }
        })
        const requestSignal = assertPostSelf.signal
          ? AbortSignal.any([ownerController.signal, assertPostSelf.signal])
          : ownerController.signal
        try {
          await apiFetch(path, {
            method: "DELETE",
            ...communityRequestOptions(client, original, requestSignal, assertPostSelf),
          })
          assertPostSelf()
        } finally {
          subscription.unsubscribe()
        }
        await completeCommunityPublication(client, () => {
          setCanonicalCommunityChannelMember(client, channelId, userId, "notify", false, { event: true })
          removeForumSidebarProjectionExact(client, serverId, channelId)
        })
      }
      try {
        const transaction = registry.dbClient.createTransaction({ autoCommit: false, mutationFn: persist })
        transaction.mutate(() => {
          if (memberships.has(membershipId)) memberships.delete(membershipId)
          if (channels.has(channelId) && channels.get(channelId)?.pinnedAt) {
            channels.update(channelId, (row) => {
              row.pinnedAt = null
            })
          }
        })
        try {
          if (transaction.mutations.length) await transaction.commit()
          else await persist()
        } catch (error) {
          assertPostSelf()
          throw error
        }
        assertPostSelf()
      } finally {
        try {
          origin.assertOwner(original)
          for (const resource of resources) {
            if (client.getQueryCache().find({ queryKey: resource.queryKey, exact: true }) === resource) {
              void client.invalidateQueries({ queryKey: resource.queryKey, exact: true }).catch(() => undefined)
            }
          }
        } catch {}
      }
    },
  })
  const capture = useCallback((input: LeaveSidebarThreadArgs): Intent => {
    input.assertActive?.()
    return {
      ...input,
      original: origin.begin().token,
      resources: [
        communityKeys.channelMembers(input.channelId),
        communityKeys.threadParticipants(input.channelId),
      ].flatMap((queryKey) => client.getQueryCache().findAll({ queryKey })),
    }
  }, [client, origin])
  const assertCurrent = useCallback((args: Intent) => {
    origin.assert(args.original)
    args.assertActive?.()
  }, [origin])
  const assertSuccess = useCallback((args: Intent) => {
    origin.assertOwner(args.original)
    args.assertActive?.()
  }, [origin])
  return useNativeMutationFacade(native, capture, assertCurrent, { assertSuccess })
}
