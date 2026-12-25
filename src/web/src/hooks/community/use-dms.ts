"use client"
import { loadAndSeedProfiles } from "@/lib/community/account-cache-lifecycle"
import { getCommunityDbRegistry } from "@/lib/community-db/collections"

import {
  useQuery,
  useQueryClient,
  type QueryClient,
  type QueryFunctionContext,
  type UseQueryResult,
} from "@tanstack/react-query"
import { communityUserProfilePatch } from "@/lib/community/social/profile-seed"
import { communityKeys } from "@/lib/query-keys"
import { isGroupDmConversationItem, parseCommunityDmsRead } from "@alook/shared"
import { apiFetch } from "@/lib/api/client"
import type { DM } from "@/lib/community/models/people"
import { useMemo } from "react"
import { useDmProjection } from "@/lib/community-db/projections"
import {
  assertCommunityLiveSnapshotTokenCurrent,
  captureCommunityLiveSnapshotToken,
  publishCommunityLiveSnapshot,
} from "@/lib/community-db/sync"
import { useCommunityOnlineAccount } from "./community-origin"

const EMPTY_DMS: readonly DM[] = Object.freeze([])

const loadDms = (context: QueryFunctionContext, token: ReturnType<typeof captureCommunityLiveSnapshotToken>) => {
  const registry = getCommunityDbRegistry(context.client)
  return loadAndSeedProfiles(
    async origin => {
      const raw = await apiFetch<unknown>("/api/community/users/me/dms", { ...origin, signal: context.signal })
      if (!registry?.accountId) throw new DOMException("Missing DM viewer", "AbortError")
      const convs = (raw as { conversations?: Array<{ id?: unknown; hasSidechats?: unknown }> })?.conversations
      const hasSidechatsIds = Array.isArray(convs)
        ? convs.flatMap((c) => (c?.hasSidechats === true && typeof c.id === "string" ? [c.id] : [])) : []
      return { data: parseCommunityDmsRead(raw, registry.accountId), hasSidechatsIds }
    },
    ({ data }) => data.conversations.flatMap(item =>
      isGroupDmConversationItem(item)
        ? item.memberPreviews.map(profile => communityUserProfilePatch(profile.id, profile))
        : [communityUserProfilePatch(item.profile.id, item.profile)],
    ),
    registry,
    context.signal,
    token,
  )
}

export const dmsProjectedQueryFn = (
  queryClient: QueryClient,
) => async (context: QueryFunctionContext) => {
  const publicationToken = captureCommunityLiveSnapshotToken(queryClient)
  const { data, hasSidechatsIds } = await loadDms(context, publicationToken)
  assertCommunityLiveSnapshotTokenCurrent(queryClient, publicationToken, context.signal)
  await publishCommunityLiveSnapshot(queryClient, {
    snapshot: { kind: "dms", data },
    proof: { kind: "structural", token: publicationToken, signal: context.signal },
  })
  return { ids: data.conversations.map((dm) => dm.id), ...(hasSidechatsIds.length > 0 ? { hasSidechatsIds } : {}) }
}

export function useDms(
  enabled = true,
  subscribed = enabled,
  options?: { includePresence?: boolean },
): UseQueryResult<{ ids: string[]; hasSidechatsIds?: string[] }> & { dms: DM[]; isDisplayReady: boolean; isInitialError: boolean } {
  const dbDms = useDmProjection(
    options?.includePresence === undefined ? undefined : { includePresence: options.includePresence },
  )
  const onlineAccount = useCommunityOnlineAccount()
  const queryClient = useQueryClient()
  const queryFn = useMemo(
    () => dmsProjectedQueryFn(queryClient),
    [queryClient],
  )
  const query = useQuery({
    queryKey: communityKeys.dms(),
    queryFn,
    enabled: enabled && onlineAccount,
    subscribed,
    // Reuse recent projected DMs across layout mounts; WS/reconnect invalidate explicitly.
    staleTime: 30_000,
  })
  const dms = useMemo(() => {
    if (!dbDms || dbDms.length === 0) return EMPTY_DMS as DM[]
    const ids = query.data?.hasSidechatsIds
    if (!ids?.length) return dbDms
    const set = new Set(ids)
    return dbDms.map((dm) => (set.has(dm.id) && !dm.hasSidechats ? { ...dm, hasSidechats: true } : dm))
  }, [dbDms, query.data?.hasSidechatsIds])
  const isDisplayReady = dbDms !== undefined && (dbDms.length > 0 || query.data?.ids?.length === 0)
  return {
    ...query,
    dms,
    isDisplayReady,
    isInitialError: onlineAccount && query.isError && !isDisplayReady,
  }
}
