"use client"
import { loadBotDirectory } from "@/lib/community/bots/bot-directory-read"
import { webSdk } from "@/lib/alook-sdk"

import { useMemo } from "react"
import {
useInfiniteQuery,
useQueryClient,
replaceEqualDeep,
type InfiniteData,
type QueryClient,
type QueryKey,
} from "@tanstack/react-query"
import { communityKeys } from "@/lib/query-keys"
import { ApiError } from "@/lib/errors"

import { compareAuditEventsNewestFirst, type AuditEvent, type AuditLogPage } from "@/lib/community/models/audit"
import { privateEventFromAuditEvent, type PrivateEventItem } from "@/lib/community/private-events"
export type { AuditEvent, AuditLogPage } from "@/lib/community/models/audit"

const PAGE_SIZE = 50
const WAKE_TRIGGER_PAGE_SIZE = 100
export const UNOBSERVED_AUDIT_HEAD_LIMIT = 200
const EMPTY_PRIVATE_EVENTS: PrivateEventItem[] = []
const privateEventCache = new WeakMap<AuditEvent, PrivateEventItem | null>()
const pendingWakeAppends = new WeakMap<QueryClient, Map<string, { key: QueryKey; rows: AuditEvent[] }>>()

function toCachedPrivateEvent(event: AuditEvent): PrivateEventItem | null {
  if (privateEventCache.has(event)) return privateEventCache.get(event) ?? null
  const mapped = privateEventFromAuditEvent(event)
  privateEventCache.set(event, mapped)
  return mapped
}

function enqueueWakeTriggerAppend(queryClient: QueryClient, botId: string, key: QueryKey, row: AuditEvent) {
  let byBot = pendingWakeAppends.get(queryClient)
  if (!byBot) {
    byBot = new Map()
    pendingWakeAppends.set(queryClient, byBot)
  }
  const existing = byBot.get(botId)
  if (existing) {
    existing.rows.push(row)
    return
  }
  const entry = { key, rows: [row] }
  byBot.set(botId, entry)
  queueMicrotask(() => {
    const queued = pendingWakeAppends.get(queryClient)
    if (!queued || queued.get(botId) !== entry) return
    queued.delete(botId)
    if (!queryClient.getQueryState(entry.key)) return
    appendAuditEventsToCache(queryClient, entry.key, entry.rows)
  })
}

function reconcileAuditLogPages(
  previous: unknown,
  incoming: unknown,
  unobserved = false,
  retainOlderConfirmed = false,
) {
  const prev = previous as InfiniteData<AuditLogPage> | undefined
  const next = incoming as InfiniteData<AuditLogPage> | undefined
  if (!next?.pages[0]) return replaceEqualDeep(previous, incoming)
  const incomingLive = new Set(next.pages[0].liveIds)
  const confirmed = new Set(next.pages.flatMap((page) => page.events.filter((event) => !incomingLive.has(event.id)).map((event) => event.id)))
  const liveIds = new Set([...(prev?.pages[0]?.liveIds ?? []), ...incomingLive].filter((id) => !confirmed.has(id)))
  const rows = new Map(next.pages[0].events.map((event) => [event.id, event]))
  const laterPageIds = new Set(next.pages.slice(1).flatMap((page) => page.events.map((event) => event.id)))
  for (const event of prev?.pages[0]?.events ?? []) {
    if ((liveIds.has(event.id) || retainOlderConfirmed) && !rows.has(event.id) && !laterPageIds.has(event.id)) {
      rows.set(event.id, event)
    }
  }
  const ordered = [...rows.values()].sort(compareAuditEventsNewestFirst)
  const events = (unobserved || retainOlderConfirmed) ? ordered.slice(0, UNOBSERVED_AUDIT_HEAD_LIMIT) : ordered
  const retained = new Set(events.map((event) => event.id))
  const [first, ...rest] = next.pages
  return replaceEqualDeep(previous, { ...next, pages: [{ ...first, events, liveIds: [...liveIds].filter((id) => retained.has(id)) }, ...rest] })
}

export function appendBotAuditEvent(queryClient: QueryClient, botId: string, row: AuditEvent) {
  appendAuditEventsToCache(queryClient, communityKeys.botAuditLog(botId), [row])
  const previewKey = communityKeys.botAuditPreview(botId)
  if (row.kind === "text" && queryClient.getQueryState(previewKey)) appendAuditEventsToCache(queryClient, previewKey, [row])
  const wakeKey = communityKeys.botWakeTriggers(botId)
  if (row.kind === "wake_trigger" && toCachedPrivateEvent(row) !== null && queryClient.getQueryState(wakeKey)) {
    enqueueWakeTriggerAppend(queryClient, botId, wakeKey, row)
  }
}

function appendAuditEventsToCache(queryClient: QueryClient, key: QueryKey, rows: readonly AuditEvent[]) {
  const query = queryClient.getQueryCache().find({ queryKey: key, exact: true })
  const updatedAt = query?.state.dataUpdatedAt ?? 0
  const unobserved = !query?.getObserversCount()
  let truncated = false
  queryClient.setQueryData<InfiniteData<AuditLogPage>>(key, (cache) => {
    const [first, ...rest] = cache?.pages ?? []
    const previousRows = first?.events ?? []
    const byId = new Map(previousRows.map((event) => [event.id, event]))
    const added: string[] = []
    for (const row of rows) {
      const existing = byId.get(row.id)
      if (existing && compareAuditEventsNewestFirst(existing, row) <= 0) continue
      byId.set(row.id, row)
      added.push(row.id)
    }
    if (!added.length) return cache
    const ordered = [...byId.values()].sort(compareAuditEventsNewestFirst)
    truncated = unobserved && ordered.length > UNOBSERVED_AUDIT_HEAD_LIMIT
    const events = truncated ? ordered.slice(0, UNOBSERVED_AUDIT_HEAD_LIMIT) : ordered
    const retained = new Set(events.map((event) => event.id))
    const liveIds = [...new Set([...added, ...(first?.liveIds ?? [])])].filter((id) => retained.has(id))
    return { pages: [{ ...first, events, nextCursor: first?.nextCursor ?? null, liveIds }, ...rest], pageParams: cache?.pageParams ?? [null] }
  }, { updatedAt })
  if (truncated) {
    void queryClient.invalidateQueries({ queryKey: key, exact: true, refetchType: "none" })
  }
}

type BotAuditLogMode = "all" | "text" | "wake_trigger"

function useBotAuditLogQuery(
  botId: string | null | undefined,
  mode: BotAuditLogMode,
  active = true,
) {
  const enabled = Boolean(botId) && active
  const qc = useQueryClient()
  const queryKey = botId
    ? mode === "text"
      ? communityKeys.botAuditPreview(botId)
      : mode === "wake_trigger"
        ? communityKeys.botWakeTriggers(botId)
        : communityKeys.botAuditLog(botId)
    : ["disabled-bot-audit-log", mode]

  const query = useInfiniteQuery<AuditLogPage>({
    enabled,
    queryKey,
    structuralSharing: (prev, next) => reconcileAuditLogPages(
      prev,
      next,
      !qc.getQueryCache().find({ queryKey, exact: true })?.getObserversCount(),
      mode === "wake_trigger",
    ),
    initialPageParam: null as AuditLogPage["nextCursor"],
    queryFn: async (context) => {
      const resource = qc.getQueryCache().find({ queryKey, exact: true })
      const { pageParam } = context
      const cursor = pageParam as AuditLogPage["nextCursor"]
      const loaded = await loadBotDirectory<AuditLogPage>(
        context,
        (options) => webSdk.bots.getAuditLog<AuditLogPage>(
          botId!,
          {
            limit: mode === "text" ? 10 : mode === "wake_trigger" ? WAKE_TRIGGER_PAGE_SIZE : PAGE_SIZE,
            ...(mode === "text"
              ? { kind: "text" as const }
              : mode === "wake_trigger" ? { kind: "wake_trigger" as const } : {}),
            ...(cursor ? { beforeCreatedAt: cursor.beforeCreatedAt, beforeId: cursor.beforeId } : {}),
          },
          options,
        ),
      )
      const page = {
        ...loaded,
        events: mode === "wake_trigger"
          ? loaded.events.filter((event) => toCachedPrivateEvent(event) !== null)
          : loaded.events,
        authoritative: true,
      }
      if (context.signal.aborted || resource && qc.getQueryCache().find({ queryKey, exact: true }) !== resource) throw new DOMException("Retired activity read", "AbortError")
      if (cursor) return page
      const retained = qc.getQueryData<InfiniteData<AuditLogPage>>(queryKey)
      if (retained && retained.pages.length > 1) {
        const known = new Set(retained.pages.flatMap(previous => previous.events.map(event => event.id)))
        const added = page.events.filter(event => !known.has(event.id))
        if (added.length) appendAuditEventsToCache(qc, queryKey, added)
      }
      const fetchedIds = new Set(page.events.map((event) => event.id))
      const current = qc.getQueryData<InfiniteData<AuditLogPage>>(queryKey)?.pages[0]
      const liveIds = new Set(current?.liveIds)
      const arrived = current?.events.filter((event) => liveIds.has(event.id) && !fetchedIds.has(event.id)) ?? []
      return arrived.length ? { ...page, events: [...arrived, ...page.events], liveIds: arrived.map((event) => event.id) } : page
    },
    retry: (count, error) => !(error instanceof ApiError && error.status === 404) && count < 1,
    staleTime: 30_000,
    getNextPageParam: (last) => last.nextCursor,
  })

  const events = useMemo(() => {
    if (!query.data) return [] as AuditEvent[]
    const seen = new Set<string>()
    const out: AuditEvent[] = []
    for (const p of query.data.pages) {
      for (const e of p.events) {
        if (seen.has(e.id)) continue
        seen.add(e.id)
        out.push(e)
      }
    }
    return out
  }, [query.data])

  return {
    events,
    error: query.error,
    isError: query.isError,
    refetch: query.refetch,
    isLoading: query.isLoading,
    isFetching: query.isFetching,
    fetchNextPage: query.fetchNextPage,
    hasNextPage: query.hasNextPage,
    isFetchingNextPage: query.isFetchingNextPage,
    isFetchNextPageError: query.isFetchNextPageError,
    loadedPageCount: query.data?.pages.length ?? 0,
    hasData: query.data !== undefined,
  }
}

export function useBotAuditLog(botId: string | null | undefined, textOnly = false) {
  return useBotAuditLogQuery(botId, textOnly ? "text" : "all")
}

export function useBotPrivateEvents(
  botId: string | null | undefined,
  enabled = true,
): PrivateEventItem[] {
  const { events } = useBotAuditLogQuery(botId, "wake_trigger", enabled)
  return useMemo(() => {
    if (!botId || events.length === 0) return EMPTY_PRIVATE_EVENTS
    const out: PrivateEventItem[] = []
    for (const event of events) {
      const mapped = toCachedPrivateEvent(event)
      if (mapped) out.push(mapped)
    }
    return out.length > 0 ? out : EMPTY_PRIVATE_EVENTS
  }, [botId, events])
}
