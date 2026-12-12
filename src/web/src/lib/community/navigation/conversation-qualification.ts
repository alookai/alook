import type { ChannelRow } from "@/lib/community-db/schema"
import { communityKeys } from "@/lib/query-keys"
import type { QueryClient } from "@tanstack/react-query"
import { assertCommunitySnapshotTokenCurrent, captureCommunityLiveSnapshotToken } from "@/lib/community-db/sync"

export type ConversationEntryProof = {
  channelId: string
  archivedForumOpenerId?: string
  proof: ReturnType<typeof captureCommunityLiveSnapshotToken>
}

export type ConversationListScope = {
  proof: ReturnType<typeof captureChannelMetadataToken>
  tag: string | null
}

export function conversationListScopeKey({ proof, tag }: ConversationListScope) {
  const channelId = proof.channelId!
  const parentId = proof.channelLineage?.parentChannelId
  return [proof.viewerId, channelId, tag, proof.accountEpoch, proof.accessEpoch, proof.ownerGeneration,
    proof.channelScopes.get(channelId)?.generation ?? 0,
    parentId ?? null, parentId ? proof.channelScopes.get(parentId)?.generation ?? 0 : 0] as const
}

export function captureChannelMetadataToken(client: QueryClient, channelId: string) {
  return captureCommunityLiveSnapshotToken(client, channelId)
}

export function isChannelMetadataTokenCurrent(token: ReturnType<typeof captureChannelMetadataToken>) {
  try { assertCommunitySnapshotTokenCurrent(token.queryClient, token, undefined); return true }
  catch { return false }
}

export function verifiedArchivedForumEntry(client: QueryClient, channel: ChannelRow) {
  if (!channel.archived || channel.type !== "thread" || !channel.serverId || !channel.parentChannelId || !channel.parentMessageId) return
  for (const query of client.getQueryCache().findAll({ queryKey: communityKeys.conversationEntries(channel.id) })) {
    const entry = query.state.data as ConversationEntryProof | undefined
    if (entry?.archivedForumOpenerId !== channel.parentMessageId || entry.channelId !== channel.id
      || entry.proof.queryClient !== client || entry.proof.channelLineage?.parentChannelId !== channel.parentChannelId
      || !isChannelMetadataTokenCurrent(entry.proof)) continue
    const parent = entry.proof.registry?.collections.channels.get(channel.parentChannelId)
    if (parent?.type === "forum" && !parent.pending && !parent.archived && parent.serverId === channel.serverId) return entry
  }
}
