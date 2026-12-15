import { CommunityChannelResourceSchema, CommunityResourceProfileSchema, CommunityServerResourceSchema } from "@alook/shared/community-resources"
import { channelLocalSchema, channelSchema, serverSchema, type ChannelRow, type ChannelMembershipRow, type CommunityCollectionName, type NotificationSettingRow, type ServerRow } from "@alook/shared/community-cache"
export { serverSchema, categorySchema, channelLocalSchema, channelSchema, serverMembershipSchema, channelMembershipSchema, profileSchema, messageSchema, readStateSchema, friendshipSchema, readStateClockSchema, folderSchema, serverRailSchema, folderItemSchema, notificationSettingSchema, communityCollectionSchemas, type CommunityCollectionName, type CommunityCollectionRows, type ServerRow, type CategoryRow, type ChannelRow, type ServerMembershipRow, type ChannelMembershipRow, type ProfileRow, type MessageRow, type FriendshipRow, type ReadStateRow, type ReadStateClockRow, type AttentionScopeRow, type AttentionItemRow, type FolderRow, type FolderItemRow, type NotificationSettingRow } from "@alook/shared/community-cache"

const strippedServerResourceSchema = CommunityServerResourceSchema.strip()
export const strippedChannelResourceSchema = CommunityChannelResourceSchema.strip()
export const strippedProfileResourceSchema = CommunityResourceProfileSchema.strip()
const strippedChannelLocalSchema = channelLocalSchema.partial().strip()

export function isCommunityDbCollectionKey(
  key: readonly unknown[],
  scopeId: string,
  ...names: CommunityCollectionName[]
): boolean {
  return (
    key.length === 4
    && key[0] === "community"
    && key[1] === "db"
    && key[2] === scopeId
    && names.includes(key[3] as CommunityCollectionName)
  )
}

export function canonicalServerRow(
  input: Pick<ServerRow, "id" | "name"> & Partial<Omit<ServerRow, "id" | "name">>,
  previous?: ServerRow,
): ServerRow {
  const fields = Object.fromEntries(Object.entries(input).filter(([, value]) => value !== undefined))
  return serverSchema.parse(strippedServerResourceSchema.parse({ ...previous, ...fields }))
}

export function canonicalChannelRow(
  input: Pick<ChannelRow, "id" | "type"> & Partial<Omit<ChannelRow, "id" | "type" | "name">> & { name?: string | null },
  previous?: ChannelRow,
): ChannelRow {
  const fields = Object.fromEntries(Object.entries(input).filter(([, value]) => value !== undefined))
  const resource = strippedChannelResourceSchema.parse({ ...previous, ...fields })
  const local = strippedChannelLocalSchema.parse({ ...previous, ...fields })
  return channelSchema.parse({ ...resource, ...local,
    muted: input.muted ?? previous?.muted ?? false,
    tags: input.tags ?? previous?.tags ?? [],
    pending: input.pending ?? previous?.pending ?? false,
  })
}

export function serverMembershipKey(serverId: string, userId: string) {
  return `${serverId}:${userId}`
}

export function channelMembershipKey(
  channelId: string,
  userId: string,
  relation: ChannelMembershipRow["relation"],
) {
  return `${channelId}:${userId}:${relation}`
}

export function canonicalChannelMembershipRow(
  channelId: string,
  userId: string,
  relation: ChannelMembershipRow["relation"],
  fields: Omit<ChannelMembershipRow, "id" | "channelId" | "userId" | "relation">,
): ChannelMembershipRow {
  return { ...fields, id: channelMembershipKey(channelId, userId, relation), channelId, userId, relation }
}

export function folderItemKey(folderId: string, serverId: string) {
  return `${folderId}:${serverId}`
}

export function notificationSettingKey(
  row: Pick<NotificationSettingRow, "serverId" | "channelId">,
) {
  if (row.channelId) return `channel:${row.channelId}`
  if (row.serverId) return `server:${row.serverId}`
  throw new Error("notification setting target missing")
}
