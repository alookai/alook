"use client"

import { useContext, useMemo, useSyncExternalStore } from "react"
import { QueryClientContext, type QueryClient } from "@tanstack/react-query"
import { useChannelsByIds } from "@/lib/community-db/projections"
import { isViewerOwnedBotProfile } from "@/lib/community/social/bot-ownership"
import { communityKeys } from "@/lib/query-keys"

type AuthorIdentityProfile = {
  kind?: "human" | "bot"
  ownerUserId?: string | null
  ownedByViewer?: boolean
}

type ScopedMemberEntry = {
  userId?: string | null
  isBot?: boolean
  kind?: string
}

type ServerMembersCacheShape = {
  pages?: ReadonlyArray<{ members?: readonly ScopedMemberEntry[] }>
}

type ChannelMembersCacheShape = {
  members?: readonly ScopedMemberEntry[]
}

function collectScopedServerBotIds(
  queryClient: QueryClient | undefined,
  serverId: string,
  channelId: string | undefined,
): Set<string> | undefined {
  if (!queryClient) return undefined
  let botIds: Set<string> | undefined
  const recordMembers = (members: readonly ScopedMemberEntry[] = []) => {
    for (const member of members) {
      if (member.userId && (member.isBot === true || member.kind === "bot")) {
        botIds ??= new Set<string>()
        botIds.add(member.userId)
      }
    }
  }

  for (const query of queryClient.getQueryCache().findAll({ queryKey: communityKeys.members(serverId) })) {
    const data = query.state.data as ServerMembersCacheShape | undefined
    for (const page of data?.pages ?? []) recordMembers(page.members)
  }

  if (channelId) {
    for (const query of queryClient.getQueryCache().findAll({ queryKey: ["community", "channels", channelId, "members"] })) {
      recordMembers((query.state.data as ChannelMembersCacheShape | undefined)?.members)
    }
  }

  return botIds
}

function isMatchingScopedMemberQuery(
  queryKey: readonly unknown[],
  serverId: string,
  channelId: string | undefined,
): boolean {
  if (queryKey[0] !== "community" || queryKey[3] !== "members") return false
  return (queryKey[1] === "servers" && queryKey[2] === serverId)
    || Boolean(channelId && queryKey[1] === "channels" && queryKey[2] === channelId)
}

const getServerSnapshot = () => 0

/**
 * Resolves visible Bot author IDs for message-chain folding without bypassing
 * per-server `Hide My Bots` privacy:
 * - Inside a server (`serverId` present): an author is treated as a Bot ONLY if
 *   it is the viewer's own bot OR the server-scoped member cache (`members(serverId)`
 *   / `channelMembers(channelId)`) explicitly marks `isBot: true` / `kind: "bot"`.
 *   NEVER falls back to the warm global profile cache for other users' bots.
 * - Outside a server (DMs / Group DMs / Workbench): global identity `kind === "bot"`
 *   is already viewer-scoped.
 */
export function useScopedBotAuthorIds({
  channelId,
  serverId,
  authorProfiles,
  viewerUserId,
  overrideBotAuthorIds,
}: {
  channelId?: string
  serverId?: string | null
  authorProfiles: ReadonlyMap<string, AuthorIdentityProfile>
  viewerUserId?: string | null
  overrideBotAuthorIds?: ReadonlySet<string>
}): ReadonlySet<string> | undefined {
  const queryClient = useContext(QueryClientContext)
  const needsChannelLookup = Boolean(!overrideBotAuthorIds && serverId === undefined && channelId)
  const channelLookupIds = useMemo(
    () => (needsChannelLookup && channelId ? [channelId] : []),
    [channelId, needsChannelLookup],
  )
  const channels = useChannelsByIds(channelLookupIds)
  const resolvedServerId = serverId !== undefined
    ? serverId
    : (channelId ? (channels.get(channelId)?.serverId ?? null) : null)

  const memberCacheRevision = useSyncExternalStore(
    useMemo(() => {
      if (!queryClient || !resolvedServerId || overrideBotAuthorIds) return () => () => {}
      return (onStoreChange: () => void) => queryClient.getQueryCache().subscribe((event) => {
        if (!isMatchingScopedMemberQuery(event.query.queryKey, resolvedServerId, channelId)) return
        onStoreChange()
      })
    }, [channelId, overrideBotAuthorIds, queryClient, resolvedServerId]),
    useMemo(() => {
      if (!queryClient || !resolvedServerId || overrideBotAuthorIds) return () => 0
      return () => {
        const queries = [
          ...queryClient.getQueryCache().findAll({ queryKey: communityKeys.members(resolvedServerId) }),
          ...(channelId ? queryClient.getQueryCache().findAll({ queryKey: ["community", "channels", channelId, "members"] }) : []),
        ]
        let stamp = 0
        for (const query of queries) stamp += query.state.dataUpdatedAt + query.state.dataUpdateCount
        return stamp
      }
    }, [channelId, overrideBotAuthorIds, queryClient, resolvedServerId]),
    getServerSnapshot,
  )

  return useMemo<ReadonlySet<string> | undefined>(() => {
    void memberCacheRevision
    if (overrideBotAuthorIds) return overrideBotAuthorIds

    if (resolvedServerId) {
      const botIds = collectScopedServerBotIds(queryClient, resolvedServerId, channelId)
      let merged = botIds
      if (viewerUserId) {
        for (const [id, profile] of authorProfiles) {
          if (isViewerOwnedBotProfile(profile, viewerUserId)) {
            merged ??= new Set<string>()
            merged.add(id)
          }
        }
      }
      return merged
    }

    if (authorProfiles.size === 0) return undefined
    let botIds: Set<string> | undefined
    for (const [id, profile] of authorProfiles) {
      if (profile.kind === "bot") {
        botIds ??= new Set<string>()
        botIds.add(id)
      }
    }
    return botIds
  }, [authorProfiles, channelId, memberCacheRevision, overrideBotAuthorIds, queryClient, resolvedServerId, viewerUserId])
}
