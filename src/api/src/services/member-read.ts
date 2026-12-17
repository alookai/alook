import { COMMUNITY_CONTRACT_VERSION, communityReadSchemas, isHiddenServerBotRow, projectCommunityResourceProfile, type CommunityContract } from "@alook/shared"
import { queries, type Database } from "@alook/shared/db"
import { requireMessageSurfaceAccess, type ApiMessageSurfaceAccess } from "./permissions"

const DEFAULT_CHANNEL_MEMBERS_LIMIT = 200
const MAX_CHANNEL_MEMBERS_LIMIT = 200

export type ApiReadMembersResult =
  | { ok: true; data: unknown; contract: CommunityContract }
  | { ok: false; status: 400 | 401 | 403 | 404; error: string }

export async function readCommunityMembers(
  db: Database,
  channelId: string,
  userId: string,
  relation: string | null,
  contract: CommunityContract = COMMUNITY_CONTRACT_VERSION,
  pagination?: { limit?: number; cursor?: string; q?: string },
  prefetchedAccess?: ApiMessageSurfaceAccess,
): Promise<ApiReadMembersResult> {
  const access = prefetchedAccess
    ? { ok: true as const, value: prefetchedAccess }
    : await requireMessageSurfaceAccess(db, channelId, userId)
  if (!access.ok) return { ok: false, status: access.status, error: access.error }
  if (relation !== "access" && relation !== "notify") {
    return { ok: false, status: 400, error: "relation must be access or notify" }
  }
  const channel = access.value.channel
  if (!channel) return { ok: false, status: 404, error: "not found" }

  const limit = Math.max(
    1,
    Math.min(pagination?.limit ?? DEFAULT_CHANNEL_MEMBERS_LIMIT, MAX_CHANNEL_MEMBERS_LIMIT),
  )
  const searchQuery = pagination?.q?.trim() || undefined
  const pageOpts = pagination
    ? {
        limit: limit + 1,
        ...(pagination.cursor ? { cursor: pagination.cursor } : {}),
        ...(searchQuery ? { q: searchQuery } : {}),
      }
    : undefined

  const isGroupSurface = access.value.surface === "group_dm"
  const isGroupThread =
    access.value.surface === "channel"
    && !channel.serverId
    && channel.type === "thread"
    && Boolean(channel.parentChannelId)
  const isGroupScoped = isGroupSurface || isGroupThread
  const isAccessRosterSurface =
    access.value.surface === "dm" || access.value.surface === "work_thread" || isGroupScoped
  let rawRelations: Array<{
    userId: string
    source: string
    addedBy?: string | null
    addedAt?: string
    name?: string | null
  }> =
    relation === "notify"
      ? (pageOpts
          ? await queries.communityThread.listThreadParticipants(db, channelId, pageOpts)
          : await queries.communityThread.listThreadParticipants(db, channelId)
        ).map((row) => ({ userId: row.userId, source: row.source }))
      : isGroupScoped
        ? (
            await queries.communityGroupDm.listGroupDmMembersWithMeta(
              db,
              isGroupThread ? channel.parentChannelId! : channelId,
            )
          ).map((row) => ({
            userId: row.userId,
            source: row.source ?? "explicit",
            addedBy: row.addedBy,
            addedAt: row.addedAt,
            name: row.name,
          }))
        : access.value.surface === "dm" || access.value.surface === "work_thread"
          ? (await queries.communityChannel.listChannelMemberUserIds(db, channelId)).map((id) => ({
              userId: id,
              source: "explicit",
            }))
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
  const nextCursor =
    hasMore && relations.length > 0 ? relations[relations.length - 1]!.userId : null

  const ids = relations.map((row) => row.userId)
  let users: Array<{
    id: string
    name: string
    discriminator: string
    image: string | null
    avatarVersion: number
    isBot?: boolean
    ownerUserId?: string | null
  }>
  let serverMembers: Awaited<ReturnType<typeof queries.communityMember.getMembersByUserIds>>
  let userProfiles: Awaited<ReturnType<typeof queries.communityUserProfile.getProfilesByUserIds>>
  if (channel.serverId) {
    serverMembers = await queries.communityMember.getMembersByUserIds(db, channel.serverId, ids)
    userProfiles = []
    const hydratedFromMembers = serverMembers.filter(
      (row) =>
        typeof row.userName === "string"
        && typeof row.discriminator === "string"
        && typeof row.userAvatarVersion === "number",
    )
    const hydratedIds = new Set(hydratedFromMembers.map((row) => row.userId))
    const missingUserIds = ids.filter((id) => !hydratedIds.has(id))
    const fallbackUsers =
      missingUserIds.length > 0 ? await queries.user.getUsersByIds(db, missingUserIds) : []
    users = [
      ...hydratedFromMembers.map((row) => ({
        id: row.userId,
        name: row.userName,
        discriminator: row.discriminator,
        image: row.userImage,
        avatarVersion: row.userAvatarVersion,
      })),
      ...fallbackUsers,
    ]
  } else {
    ;[users, serverMembers, userProfiles] = await Promise.all([
      isGroupScoped
        ? queries.user.getUsersByIdsInternal(db, ids)
        : queries.user.getUsersByIds(db, ids),
      Promise.resolve([]),
      ids.length > 0
        ? queries.communityUserProfile.getProfilesByUserIds(db, ids)
        : Promise.resolve([]),
    ])
  }
  const memberByUser = new Map(serverMembers.map((row) => [row.userId, row]))
  const userProfileByUser = new Map(userProfiles.map((row) => [row.userId, row]))
  const hiddenGroupBotIds = isGroupScoped
    ? await queries.communityUserProfile.resolveHiddenBotIdsForViewer(
        db,
        userId,
        users.map((row) => ({
          id: row.id,
          isBot: "isBot" in row ? row.isBot : false,
          ownerUserId: "ownerUserId" in row ? row.ownerUserId : null,
        })),
        { alwaysHideNonFriends: true },
      )
    : new Set<string>()
  const profiles = users.map((row) => {
    const internal = "isBot" in row ? row : null
    const serverMember = memberByUser.get(row.id)
    const userProfile = userProfileByUser.get(row.id)
    const isBot = internal ? internal.isBot === true : Boolean(channel.serverId && serverMember?.userIsBot === true)
    const revealBot = internal
      ? internal.isBot === true && !hiddenGroupBotIds.has(row.id)
      : Boolean(channel.serverId && serverMember?.userIsBot === true && !isHiddenServerBotRow(serverMember))
    const ownerUserId = internal ? internal.ownerUserId : (serverMember?.userOwnerUserId ?? null)
    return projectCommunityResourceProfile({
      id: row.id,
      name: row.name,
      discriminator: row.discriminator,
      image: row.image,
      avatarVersion: row.avatarVersion,
      isBot,
      revealBot,
      ownerUserId,
      viewerId: userId,
      statusEmoji: serverMember ? serverMember.statusEmoji : (userProfile?.statusEmoji ?? null),
      statusText: serverMember ? serverMember.statusText : (userProfile?.statusText ?? null),
      includeStatus: Boolean(serverMember || !channel.serverId),
    })
  })
  const available = new Set(profiles.map((profile) => profile.id))
  const data = communityReadSchemas(contract).members.parse({
    contractVersion: contract,
    channelId,
    relation,
    members: relations
      .filter((row) => available.has(row.userId))
      .map((row) => ({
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
  })
  return { ok: true, data, contract }
}
