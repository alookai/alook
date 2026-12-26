"use client"

import { useMutation, useQueryClient } from "@tanstack/react-query"
import { apiFetch } from "@/lib/api/client"
import { communityKeys } from "@/lib/query-keys"
import {
  CommunityGroupDmReadItemSchema,
  type CommunityGroupDmReadItem,
} from "@alook/shared"
import {
  patchCanonicalCommunityChannel,
  publishCommunityGroupDmCreated,
  retireCommunityChannelReading,
} from "@/lib/community-db/sync"
import { getCommunityDbRegistry } from "@/lib/community-db/collections"

const voluntaryGroupDmExits = new Set<string>()

export function markVoluntaryGroupDmExit(channelId: string) {
  voluntaryGroupDmExits.add(channelId)
}

export function consumeVoluntaryGroupDmExit(channelId: string): boolean {
  return voluntaryGroupDmExits.delete(channelId)
}

export function useCreateGroupDm() {
  const queryClient = useQueryClient()
  return useMutation({
    mutationFn: async (input: { memberIds: string[]; name?: string | null }): Promise<CommunityGroupDmReadItem> => {
      const response = await apiFetch<{ conversation: unknown }>("/api/community/users/me/group-dms", {
        method: "POST",
        body: JSON.stringify({
          memberIds: input.memberIds,
          name: input.name ?? null,
        }),
      })
      const conversation = CommunityGroupDmReadItemSchema.parse(response.conversation)
      publishCommunityGroupDmCreated(queryClient, conversation)
      void queryClient.invalidateQueries({ queryKey: communityKeys.dms(), exact: true })
      return conversation
    },
  })
}

export function useInviteGroupDmMembers(channelId: string) {
  const queryClient = useQueryClient()
  return useMutation({
    mutationFn: async (userIds: string[]) => {
      const response = await apiFetch<{ ok: true; addedUserIds: string[]; memberCount: number }>(
        `/api/community/channels/${encodeURIComponent(channelId)}/members`,
        {
          method: "POST",
          body: JSON.stringify({ userIds }),
        },
      )
      patchCanonicalCommunityChannel(queryClient, channelId, (row) => ({
        ...row,
        memberCount: response.memberCount,
      }), ["memberCount"])
      void queryClient.invalidateQueries({ queryKey: communityKeys.channelMembers(channelId, "access"), exact: true })
      void queryClient.invalidateQueries({ queryKey: communityKeys.dms(), exact: true })
      return response
    },
  })
}

export function useRenameGroupDm(channelId: string) {
  const queryClient = useQueryClient()
  return useMutation({
    mutationFn: async (name: string | null) => {
      const trimmed = name?.trim() ? name.trim() : null
      await apiFetch(`/api/community/channels/${encodeURIComponent(channelId)}`, {
        method: "PATCH",
        body: JSON.stringify({ name: trimmed }),
      })
      patchCanonicalCommunityChannel(queryClient, channelId, (row) => ({ ...row, name: trimmed }), ["name"])
      void queryClient.invalidateQueries({ queryKey: communityKeys.dms(), exact: true })
      return trimmed
    },
  })
}

export function useRemoveGroupDmMember(channelId: string) {
  const queryClient = useQueryClient()
  return useMutation({
    mutationFn: async ({ userId, isSelf }: { userId: string; isSelf: boolean }) => {
      if (isSelf) markVoluntaryGroupDmExit(channelId)
      try {
        await apiFetch(
          `/api/community/channels/${encodeURIComponent(channelId)}/members/${encodeURIComponent(userId)}`,
          { method: "DELETE" },
        )
      } catch (err) {
        if (isSelf) consumeVoluntaryGroupDmExit(channelId)
        throw err
      }
      if (isSelf) {
        const registry = getCommunityDbRegistry(queryClient)
        if (registry) {
          retireCommunityChannelReading(registry, channelId, { reason: "read-denied", serverId: null })
        }
      } else {
        patchCanonicalCommunityChannel(queryClient, channelId, (row) => (
          row.memberCount != null
            ? { ...row, memberCount: Math.max(1, row.memberCount - 1) }
            : row
        ), ["memberCount"])
        void queryClient.invalidateQueries({ queryKey: communityKeys.channelMembers(channelId, "access"), exact: true })
      }
      void queryClient.invalidateQueries({ queryKey: communityKeys.dms(), exact: true })
    },
  })
}

export function useDissolveGroupDm(channelId: string) {
  const queryClient = useQueryClient()
  return useMutation({
    mutationFn: async () => {
      markVoluntaryGroupDmExit(channelId)
      try {
        await apiFetch(`/api/community/channels/${encodeURIComponent(channelId)}`, {
          method: "DELETE",
        })
      } catch (err) {
        consumeVoluntaryGroupDmExit(channelId)
        throw err
      }
      const registry = getCommunityDbRegistry(queryClient)
      if (registry) {
        retireCommunityChannelReading(registry, channelId, { reason: "resource-deleted", serverId: null })
      }
      void queryClient.invalidateQueries({ queryKey: communityKeys.dms(), exact: true })
    },
  })
}
