"use client"

import { useContext, useMemo } from "react"
import { QueryClient, QueryClientContext, useQuery } from "@tanstack/react-query"
import { useOptionalCommunityDbRegistry } from "@/lib/community-db/projections"
import { botsOptions } from "@/lib/community/bots/bots"
import { useServerMyPreferences } from "./use-server-preferences"

const EMPTY_HIDDEN_BOT_IDS: ReadonlySet<string> = new Set()
const FALLBACK_QUERY_CLIENT = new QueryClient({
  defaultOptions: { queries: { retry: false } },
})
const HIDDEN_BOT_STALE_TIME_MS = 60_000

export function useHiddenOwnBotIds(
  serverId: string | null | undefined,
  enabled = true,
  ownedBotIds?: readonly string[],
): ReadonlySet<string> {
  const queryClient = useContext(QueryClientContext)
  const registry = useOptionalCommunityDbRegistry()
  const active = Boolean(serverId && enabled && queryClient && registry?.accountId)
  const effectiveClient = queryClient ?? FALLBACK_QUERY_CLIENT

  const botsQuery = useQuery(
    {
      ...botsOptions(),
      enabled: active && ownedBotIds === undefined,
      staleTime: HIDDEN_BOT_STALE_TIME_MS,
    },
    effectiveClient,
  )
  const resolvedBotIds = useMemo(
    () => ownedBotIds ?? botsQuery.data?.bots.map((bot) => bot.id),
    [ownedBotIds, botsQuery.data?.bots],
  )
  const hasOwnedBots = Boolean(resolvedBotIds && resolvedBotIds.length > 0)
  const prefsQuery = useServerMyPreferences(serverId, active && hasOwnedBots, {
    staleTime: HIDDEN_BOT_STALE_TIME_MS,
    queryClient: effectiveClient,
  })
  const hideMyBots = prefsQuery?.data?.hideMyBots === true

  return useMemo(() => {
    if (!active || !hideMyBots || !resolvedBotIds || resolvedBotIds.length === 0) {
      return EMPTY_HIDDEN_BOT_IDS
    }
    return new Set(resolvedBotIds)
  }, [active, hideMyBots, resolvedBotIds])
}
