import { eq, inArray, type WhereCallback, type ContextFromSource } from "@tanstack/react-db"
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

export function communityJoinedMessagesQuery(
  registry: CommunityDbRegistry | null,
  channelId: string | null | undefined,
  ids?: readonly string[],
) {
  const active = Boolean(registry && (channelId === undefined || !!channelId))
  return {
    queryKey: [
      "community-joined-messages",
      getRegistryKeyId(registry),
      active,
      channelId === undefined ? "__any__" : channelId,
      ids === undefined ? "__all__" : ids.join("\0"),
    ],
    query: (q: import("@tanstack/react-db").InitialQueryBuilder) => registry && (channelId === undefined || !!channelId)
      ? q.from({ message: registry.collections.messages }).where(({ message }) => channelId === undefined ? eq(1, 1) : eq(message.channelId, channelId))
        .where(({ message }) => ids === undefined ? eq(1, 1) : inArray(message.id, [...ids]))
        .leftJoin({ child: registry.collections.channels }, ({ message, child }) => eq(message.id, child.parentMessageId))
        .leftJoin({ reply: registry.collections.messages }, ({ message, reply }) => eq(message.replyToId, reply.id))
        .select(({ message, child, reply }) => ({ message, child, reply }))
      : undefined,
  }
}
