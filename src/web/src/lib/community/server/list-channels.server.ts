import { queries } from "@alook/shared/db"
import { formatCanonicalRef, formatHandle, type StoredChannelType } from "@alook/shared"
import type {
  CommunityCliChannelGroup as ChannelGroup,
  ChannelListItem,
} from "@alook/shared"
import type { getDb } from "@/lib/db"

/**
 * Shared per-server channel-list builder for the bot arm of `GET
 * servers/[id]/channels` (single server) and `GET servers/channels` (all of a
 * bot's servers). Extracted from the pre-fold flat `listChannels` verb so the
 * two dual-actor doors emit an identical `ChannelGroup[]` shape — the folded
 * verb had this logic inline; centralizing it keeps the single/all-servers arms
 * from drifting.
 *
 * Top-level channels only (`listChannelsForMember` filters `parentChannelId IS
 * NULL`) — same visibility a human sees. Channels bucket by `categoryId`
 * (uncategorized first, then categories by position); empty category groups are
 * dropped so a private-category name never leaks. The ref is emitted through the
 * single canonical emitter (`formatCanonicalRef`), the same one send/read/ack
 * resolve against, so the list can't drift from how a ref addresses.
 */
export async function buildServerChannelGroups(
  db: ReturnType<typeof getDb>,
  server: { id: string; name: string; discriminator: string },
  memberUserId: string,
  includeResourceIds = false,
): Promise<ChannelGroup[]> {
  const [rows, categories] = await Promise.all([
    queries.communityChannel.listChannelsForMember(db, server.id, memberUserId),
    queries.communityCategory.listCategoriesByServer(db, server.id),
  ])

  const categoryById = new Map<string, { id: string; name: string; position: number | null; private: number | null }>()
  for (const c of categories) categoryById.set(c.id, c)

  const uncategorized: ChannelListItem[] = []
  const byCategory = new Map<string, ChannelListItem[]>()

  for (const c of rows) {
    const cat = c.categoryId ? categoryById.get(c.categoryId) : null
    const isPrivate = !!(cat && (cat.private ?? 0) === 1)
    const ref = formatCanonicalRef({
      type: (c.type ?? "text") as StoredChannelType,
      serverHandle: formatHandle(server.name, server.discriminator),
      name: c.name,
    })
    const item: ChannelListItem = {
      ...(includeResourceIds ? { id: c.id } : {}),
      ref: ref!,
      name: c.name,
      type: c.type,
      visibility: isPrivate ? "private" : "public",
    }
    if (!c.categoryId || !cat) {
      uncategorized.push(item)
    } else {
      const bucket = byCategory.get(c.categoryId) ?? []
      bucket.push(item)
      byCategory.set(c.categoryId, bucket)
    }
  }

  const serverGroups: ChannelGroup[] = []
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

/**
 * Group-DM counterpart to `buildServerChannelGroups`: lists temporary group
 * chats (`type = 'group_dm'`, `serverId IS NULL`) visible to `memberUserId`
 * using the exact same `ChannelGroup[]` / `ChannelListItem` wire shape so both
 * `GET servers/channels` (all channels + Bot `Servers & channels` sheet) and
 * `GET servers/resolve/channels?server=.group` share one projection.
 */
export async function buildGroupDmChannelGroups(
  db: ReturnType<typeof getDb>,
  memberUserId: string,
  includeResourceIds = false,
): Promise<ChannelGroup[]> {
  const groupDms = await queries.communityGroupDm.listGroupDMs(db, memberUserId)
  if (groupDms.length === 0) return []
  const channels: ChannelListItem[] = groupDms.map((g) => {
    const fallbackName = g.memberPreviews.map((m) => m.name).filter(Boolean).join(", ") || g.id
    return {
      ...(includeResourceIds ? { id: g.id } : {}),
      ref: formatCanonicalRef({ type: "group_dm", groupId: g.id })!,
      name: g.channel.name?.trim() || fallbackName,
      type: "group_dm",
      visibility: "private",
      memberCount: g.memberCount,
    }
  })
  return [{ category: null, channels }]
}
