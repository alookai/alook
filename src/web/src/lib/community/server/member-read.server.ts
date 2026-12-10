import { COMMUNITY_CONTRACT_VERSION, type CommunityContract, CommunityResourceProfileSchema, communityReadSchemas, queries, type Database } from "@alook/shared"
import { requireMessageSurfaceAccess } from "./permissions.server"
import { writeError } from "@/lib/middleware/helpers"
import { writeCommunityContractJSON } from "./read-contract.server"
import { canonicalUserImage } from "../storage"
import { resourceProfile } from "../social/participant-resources"

const DEFAULT_CHANNEL_MEMBERS_LIMIT = 200
const MAX_CHANNEL_MEMBERS_LIMIT = 200

export async function readCommunityMembers(
  db: Database,
  channelId: string,
  userId: string,
  relation: string | null,
  contract: CommunityContract = COMMUNITY_CONTRACT_VERSION,
  pagination?: { limit?: number; cursor?: string; q?: string },
) {
  const access = await requireMessageSurfaceAccess(db, channelId, userId)
  if (!access.ok) return writeError(access.error, access.status)
  if (relation !== "access" && relation !== "notify") return writeError("relation must be access or notify", 400)
  const channel = access.value.surface === "channel" ? access.value.channel
    : await queries.communityChannel.getChannelForMember(db, channelId, userId)
  if (!channel) return writeError("not found", 404)

  const limit = Math.max(1, Math.min(pagination?.limit ?? DEFAULT_CHANNEL_MEMBERS_LIMIT, MAX_CHANNEL_MEMBERS_LIMIT))
  const searchQuery = pagination?.q?.trim() || undefined
  const pageOpts = pagination
    ? {
        limit: limit + 1,
        ...(pagination.cursor ? { cursor: pagination.cursor } : {}),
        ...(searchQuery ? { q: searchQuery } : {}),
      }
    : undefined

  const isGroupSurface = access.value.surface === "group_dm"
  const isGroupThread = access.value.surface === "channel"
    && !channel.serverId
    && channel.type === "thread"
    && Boolean(channel.parentChannelId)
  const isGroupScoped = isGroupSurface || isGroupThread
  const isAccessRosterSurface = access.value.surface === "dm" || isGroupScoped
  let rawRelations: Array<{ userId: string; source: string; addedBy?: string | null; addedAt?: string; name?: string | null }> = relation === "notify"
    ? (pageOpts
        ? await queries.communityThread.listThreadParticipants(db, channelId, pageOpts)
        : await queries.communityThread.listThreadParticipants(db, channelId)
      ).map((row) => ({ userId: row.userId, source: row.source }))
    : isGroupScoped
      ? (await queries.communityGroupDm.listGroupDmMembersWithMeta(
          db,
          isGroupThread ? channel.parentChannelId! : channelId,
        )).map((row) => ({
          userId: row.userId,
          source: row.source ?? "explicit",
          addedBy: row.addedBy,
          addedAt: row.addedAt,
          name: row.name,
        }))
      : access.value.surface === "dm"
        ? (await queries.communityChannel.listChannelMemberUserIds(db, channelId)).map((id) => ({ userId: id, source: "explicit" }))
        : pageOpts
          ? await queries.communityMembersResolver.resolveScopeMembers(db, channelId, pageOpts)
          : await queries.communityMembersResolver.resolveScopeMembers(db, channelId)

  if (relation === "access" && isAccessRosterSurface) {
    if (searchQuery && isGroupScoped) {
      const lower = searchQuery.toLowerCase()
      rawRelations = rawRelations.filter((row) => (row.name ?? "").toLowerCase().includes(lower))
    }
    if (pagination?.cursor || rawRelations.length > limit) {
      rawRelations = [...rawRelations].sort((a, b) => a.userId.localeCompare(b.userId))
      if (pagination?.cursor) {
        const cursor = pagination.cursor
        rawRelations = rawRelations.filter((row) => row.userId > cursor)
      }
    }
  }

  const hasMore = rawRelations.length > limit
  const relations = hasMore ? rawRelations.slice(0, limit) : rawRelations
  const nextCursor = hasMore && relations.length > 0 ? relations[relations.length - 1]!.userId : null

  const ids = relations.map((row) => row.userId)
  const [users, serverMembers, userProfiles, channelScope] = await Promise.all([
    isGroupScoped
      ? queries.user.getUsersByIdsInternal(db, ids)
      : queries.user.getUsersByIds(db, ids),
    channel.serverId
      ? queries.communityMember.getMembersByUserIds(db, channel.serverId, ids)
      : Promise.resolve([]),
    !channel.serverId && ids.length > 0
      ? queries.communityUserProfile.getProfilesByUserIds(db, ids)
      : Promise.resolve([]),
    !isGroupScoped && channel.serverId
      ? queries.communityChannel.getChannelScopeDescriptor(db, channelId)
      : Promise.resolve(null),
  ])
  const isRestrictedPublic = Boolean(
    channelScope && !channelScope.isPrivate && channelScope.anchorBotAccessPolicy !== "all",
  )
  const memberByUser = new Map(serverMembers.map((row) => [row.userId, row]))
  const userProfileByUser = new Map(userProfiles.map((row) => [row.userId, row]))
  const profiles = users.map((row) => {
    const internal = "isBot" in row ? (row as { isBot?: boolean; ownerUserId?: string | null }) : null
    const serverMember = memberByUser.get(row.id)
    const userProfile = userProfileByUser.get(row.id)
    const isServerBot = !internal && serverMember?.userIsBot === true
    const isOwnServerBot = isServerBot && serverMember.userOwnerUserId === userId
    const exposeServerBotKind = isOwnServerBot || (isRestrictedPublic && isServerBot)
    return resourceProfile({
      id: row.id,
      name: CommunityResourceProfileSchema.shape.name.parse(row.name),
      discriminator: row.discriminator,
      avatar: canonicalUserImage(row.id, row.image, row.avatarVersion),
      avatarVersion: row.avatarVersion,
      ...(internal?.isBot === true
        ? {
            kind: "bot" as const,
            ...(internal.ownerUserId === userId ? { ownerUserId: userId, ownedByViewer: true } : {}),
          }
        : internal?.isBot === false
          ? { kind: "human" as const }
          : exposeServerBotKind
            ? {
                kind: "bot" as const,
                ...(isOwnServerBot ? { ownerUserId: userId, ownedByViewer: true } : {}),
              }
            : {}),
      ...(serverMember
        ? { statusEmoji: serverMember.statusEmoji, statusText: serverMember.statusText }
        : !channel.serverId
          ? { statusEmoji: userProfile?.statusEmoji ?? null, statusText: userProfile?.statusText ?? null }
          : {}),
    })
  })
  const available = new Set(profiles.map((profile) => profile.id))
  return writeCommunityContractJSON(communityReadSchemas(contract).members.parse({
    contractVersion: contract,
    channelId,
    relation,
    members: relations.filter((row) => available.has(row.userId)).map((row) => ({
      channelId,
      userId: row.userId,
      relation,
      source: row.source ?? "explicit",
      isCreator: row.userId === channel.creatorId,
      role: memberByUser.get(row.userId)?.role ?? null,
      memberId: memberByUser.get(row.userId)?.id ?? null,
      ...(row.addedBy !== undefined ? { addedBy: row.addedBy } : {}),
      ...(row.addedAt !== undefined ? { addedAt: row.addedAt } : {}),
    })),
    profiles,
    ...(pagination || hasMore ? { page: { hasMore, nextCursor } } : {}),
  }), contract)
}
