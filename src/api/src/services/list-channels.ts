import { formatCanonicalRef, formatHandle, isServerOwner, type ChannelListItem, type CommunityCliChannelGroup, type StoredChannelType } from "@alook/shared"
import { queries, withD1Retry, type Database } from "@alook/shared/db"

const SERVERS_CHANNELS_RETRY_OPTS = { route: "community/servers-channels" }

export function serverIconUrl(server: { id: string; icon: string | null }): string | null {
  if (!server.icon) return null
  return `/api/community/servers/${server.id}/icon?v=${encodeURIComponent(server.icon)}`
}

export async function buildServerChannelGroups(
  db: Database,
  server: { id: string; name: string; discriminator: string },
  memberUserId: string,
  includeResourceIds = false,
): Promise<CommunityCliChannelGroup[]> {
  const [rows, categories] = await Promise.all([
    withD1Retry(
      () => queries.communityChannel.listChannelsForMember(db, server.id, memberUserId),
      SERVERS_CHANNELS_RETRY_OPTS,
    ),
    withD1Retry(
      () => queries.communityCategory.listCategoriesByServer(db, server.id),
      SERVERS_CHANNELS_RETRY_OPTS,
    ),
  ])

  const categoryById = new Map<
    string,
    { id: string; name: string; position: number | null; private: number | null }
  >()
  for (const cat of categories) categoryById.set(cat.id, cat)

  const uncategorized: ChannelListItem[] = []
  const byCategory = new Map<string, ChannelListItem[]>()

  for (const row of rows) {
    const cat = row.categoryId ? categoryById.get(row.categoryId) : null
    const isPrivate = Boolean(cat && (cat.private ?? 0) === 1)
    const ref = formatCanonicalRef({
      type: (row.type ?? "text") as StoredChannelType,
      serverHandle: formatHandle(server.name, server.discriminator),
      name: row.name,
    })
    const item: ChannelListItem = {
      ...(includeResourceIds ? { id: row.id } : {}),
      ref: ref!,
      name: row.name,
      type: row.type,
      visibility: isPrivate ? "private" : "public",
    }
    if (!row.categoryId || !cat) {
      uncategorized.push(item)
    } else {
      const bucket = byCategory.get(row.categoryId) ?? []
      bucket.push(item)
      byCategory.set(row.categoryId, bucket)
    }
  }

  const serverGroups: CommunityCliChannelGroup[] = []
  if (uncategorized.length > 0) {
    serverGroups.push({ category: null, channels: uncategorized })
  }
  for (const cat of categories) {
    const items = byCategory.get(cat.id)
    if (!items || items.length === 0) continue
    serverGroups.push({
      category: { name: cat.name, private: (cat.private ?? 0) === 1 },
      channels: items,
    })
  }
  return serverGroups
}

export async function buildGroupDmChannelGroups(
  db: Database,
  memberUserId: string,
  includeResourceIds = false,
): Promise<CommunityCliChannelGroup[]> {
  const groupDms = await withD1Retry(
    () => queries.communityGroupDm.listGroupDMs(db, memberUserId),
    SERVERS_CHANNELS_RETRY_OPTS,
  )
  if (groupDms.length === 0) return []
  const channels: ChannelListItem[] = groupDms.map((group) => {
    const fallbackName =
      group.memberPreviews.map((member) => member.name).filter(Boolean).join(", ") || group.id
    return {
      ...(includeResourceIds ? { id: group.id } : {}),
      ref: formatCanonicalRef({ type: "group_dm", groupId: group.id })!,
      name: group.channel.name?.trim() || fallbackName,
      type: "group_dm",
      visibility: "private",
      memberCount: group.memberCount,
    }
  })
  return [{ category: null, channels }]
}

export interface ApiBotChannelsSummary {
  groups: CommunityCliChannelGroup[]
  servers: Array<{
    id: string
    name: string
    handle: string
    icon: string | null
    canLeave: boolean
  }>
}

export async function listBotServerChannels(
  db: Database,
  botUserId: string,
): Promise<ApiBotChannelsSummary> {
  const [servers, groupDmGroups] = await Promise.all([
    withD1Retry(
      () => queries.communityServer.listUserServers(db, botUserId),
      SERVERS_CHANNELS_RETRY_OPTS,
    ),
    buildGroupDmChannelGroups(db, botUserId, true),
  ])

  const perServer = await Promise.all(
    servers.map((server) => buildServerChannelGroups(db, server, botUserId, true)),
  )

  return {
    groups: [...perServer.flat(), ...groupDmGroups],
    servers: servers.map((server) => ({
      id: server.id,
      name: server.name,
      handle: formatHandle(server.name, server.discriminator),
      icon: serverIconUrl(server),
      canLeave: !isServerOwner(server.role),
    })),
  }
}
