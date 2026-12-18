import { createLiveQueryCollection, type WhereCallback, type ContextFromSource } from "@tanstack/react-db"
import type { CommunityDbRegistry } from "./collections"
import type { CommunityCollectionName } from "./schema"

export type CollectionWhere<N extends CommunityCollectionName> = WhereCallback<ContextFromSource<{ row: CommunityDbRegistry["collections"][N] }>>

const MAX_CACHED_LIVE_QUERIES = 64

type CachedLiveQuery = {
  status: string
  subscriberCount: number
  cleanup: () => Promise<void>
}

type RegistryLiveQueryCache = {
  entries: Map<string, CachedLiveQuery>
  unsubscribe: () => void
}

const registryIds = new WeakMap<CommunityDbRegistry, number>()
const registryLiveQueryCaches = new WeakMap<CommunityDbRegistry, RegistryLiveQueryCache>()
let nextRegistryId = 1

function getRegistryKeyId(registry: CommunityDbRegistry | null): number {
  if (!registry) return 0
  let id = registryIds.get(registry)
  if (id === undefined) {
    id = nextRegistryId
    nextRegistryId += 1
    registryIds.set(registry, id)
  }
  return id
}

function getRegistryLiveQueryCache(registry: CommunityDbRegistry): RegistryLiveQueryCache {
  const existing = registryLiveQueryCaches.get(registry)
  if (existing) return existing
  const entries = new Map<string, CachedLiveQuery>()
  const cleanupAll = () => {
    for (const collection of entries.values()) {
      void collection.cleanup().catch(() => undefined)
    }
    entries.clear()
  }
  const sub = registry.runtime.lifecycle.subscribe(() => {
    if (!registry.runtime.lifecycle.get().active) {
      cleanupAll()
      sub.unsubscribe()
      registryLiveQueryCaches.delete(registry)
    }
  })
  const created: RegistryLiveQueryCache = {
    entries,
    unsubscribe: () => sub.unsubscribe(),
  }
  registryLiveQueryCaches.set(registry, created)
  return created
}

function serializeFilterKey(name: string, filterKey?: readonly unknown[]): string {
  if (filterKey === undefined) return `${name}\0__all__`
  let key = name
  for (let i = 0; i < filterKey.length; i += 1) {
    key += `\0${String(filterKey[i])}`
  }
  return key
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
    const cache = getRegistryLiveQueryCache(registry)
    const cacheKey = serializeFilterKey(name, filterKey)
    const cached = cache.entries.get(cacheKey)
    if (cached && cached.status !== "cleaned-up") {
      cache.entries.delete(cacheKey)
      cache.entries.set(cacheKey, cached)
      return cached as never
    }
    const created = createLiveQueryCollection({
      query: (q) => {
        const query = q.from({ row: registry.collections[name] })
        return where ? query.where(where) : query
      },
      startSync: true,
      gcTime: 0,
    })
    cache.entries.set(cacheKey, created as unknown as CachedLiveQuery)
    if (cache.entries.size > MAX_CACHED_LIVE_QUERIES) {
      for (const [evictKey, candidate] of cache.entries) {
        if (evictKey === cacheKey) continue
        if (candidate.subscriberCount === 0) {
          cache.entries.delete(evictKey)
          void candidate.cleanup().catch(() => undefined)
          if (cache.entries.size <= MAX_CACHED_LIVE_QUERIES) break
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
