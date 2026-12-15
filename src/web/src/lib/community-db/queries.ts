import type { WhereCallback, ContextFromSource } from "@tanstack/react-db"
import type { CommunityDbRegistry } from "./collections"
import type { CommunityCollectionName } from "./schema"

export type CollectionWhere<N extends CommunityCollectionName> = WhereCallback<ContextFromSource<{ row: CommunityDbRegistry["collections"][N] }>>

const registryIds = new WeakMap<CommunityDbRegistry, number>()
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

export function communityCollectionQuery<N extends CommunityCollectionName>(
  registry: CommunityDbRegistry | null,
  name: N,
  where?: CollectionWhere<N>,
  enabled = true,
  filterKey?: readonly unknown[],
) {
  const active = Boolean(registry && enabled)
  return {
    ...(filterKey !== undefined
      ? { queryKey: ["community-collection", getRegistryKeyId(registry), name, active, ...filterKey] }
      : where === undefined
        ? { queryKey: ["community-collection", getRegistryKeyId(registry), name, active, "__all__"] }
        : {}),
    query: (q: import("@tanstack/react-db").InitialQueryBuilder) => {
      if (!registry || !enabled) return undefined
      const query = q.from({ row: registry.collections[name] })
      return where ? query.where(where) : query
    },
  }
}
