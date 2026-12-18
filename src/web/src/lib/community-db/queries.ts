import { createLiveQueryCollection, type WhereCallback, type ContextFromSource } from "@tanstack/react-db"
import type { CommunityDbRegistry } from "./collections"
import type { CommunityCollectionName } from "./schema"

export type CollectionWhere<N extends CommunityCollectionName> = WhereCallback<ContextFromSource<{ row: CommunityDbRegistry["collections"][N] }>>

const MAX_CACHED_LIVE_QUERIES = 64
const LIVE_QUERY_GC_TIME_MS = 45_000

type CachedLiveQuery = {
  status: string
  subscriberCount: number
  cleanup: () => Promise<void>
}

const registryIds = new WeakMap<CommunityDbRegistry, number>()
const registryLiveQueryCaches = new WeakMap<CommunityDbRegistry, Map<string, CachedLiveQuery>>()
let nextRegistryId = 1

function getRegistryKeyId(registry: CommunityDbRegistry | null): number {
  if (!registry) return 0
  let id = registryIds.get(registry)
  if (id === undefined) {
    id = nextRegistryId++
    registryIds.set(registry, id)
  }
  return id
}

function getRegistryLiveQueryCache(registry: CommunityDbRegistry): Map<string, CachedLiveQuery> {
  const existing = registryLiveQueryCaches.get(registry)
  if (existing) return existing
  const entries = new Map<string, CachedLiveQuery>()
  const sub = registry.runtime.lifecycle.subscribe(() => {
    if (registry.runtime.lifecycle.get().active) return
    for (const collection of entries.values()) void collection.cleanup().catch(() => undefined)
    entries.clear()
    sub.unsubscribe()
    registryLiveQueryCaches.delete(registry)
  })
  registryLiveQueryCaches.set(registry, entries)
  return entries
}

function serializeFilterKey(name: string, filterKey?: readonly unknown[]): string {
  const normalized = filterKey === undefined
    ? null
    : filterKey.map((item) => (item === undefined ? { $u: 1 } : item))
  return JSON.stringify([name, normalized])
}

const DISABLED_COMMUNITY_COLLECTION_QUERY = {
  queryKey: ["community-collection-disabled"] as const,
  query: (_q: import("@tanstack/react-db").InitialQueryBuilder) => undefined,
}

export function communityCollectionQuery<N extends CommunityCollectionName>(
  registry: CommunityDbRegistry | null,
  name: N,
  where?: CollectionWhere<N>,
  enabled = true,
  filterKey?: readonly unknown[],
) {
  if (!registry || !enabled) return DISABLED_COMMUNITY_COLLECTION_QUERY
  if (
    typeof window !== "undefined"
    && (filterKey !== undefined || where === undefined)
    && registry.runtime.lifecycle.get().active
  ) {
    const entries = getRegistryLiveQueryCache(registry)
    const cacheKey = serializeFilterKey(name, filterKey)
    const cached = entries.get(cacheKey)
    if (cached && cached.status !== "cleaned-up") {
      entries.delete(cacheKey)
      entries.set(cacheKey, cached)
      return cached as never
    }
    const created = createLiveQueryCollection({
      query: (q) => {
        const query = q.from({ row: registry.collections[name] })
        return where ? query.where(where) : query
      },
      startSync: true,
      gcTime: LIVE_QUERY_GC_TIME_MS,
    })
    entries.set(cacheKey, created as unknown as CachedLiveQuery)
    if (entries.size > MAX_CACHED_LIVE_QUERIES) {
      for (const [evictKey, candidate] of entries) {
        if (evictKey === cacheKey) continue
        if (candidate.status === "cleaned-up" || candidate.subscriberCount === 0) {
          entries.delete(evictKey)
          if (candidate.status !== "cleaned-up") void candidate.cleanup().catch(() => undefined)
          if (entries.size <= MAX_CACHED_LIVE_QUERIES) break
        }
      }
    }
    return created as never
  }
  return {
    ...(filterKey !== undefined
      ? { queryKey: ["community-collection", getRegistryKeyId(registry), name, true, ...filterKey] }
      : where === undefined
        ? { queryKey: ["community-collection", getRegistryKeyId(registry), name, true, "__all__"] }
        : {}),
    query: (q: import("@tanstack/react-db").InitialQueryBuilder) => {
      const query = q.from({ row: registry.collections[name] })
      return where ? query.where(where) : query
    },
  }
}
