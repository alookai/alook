import {
  canonicalCommunityUserImage,
  communityChannelResourceFromStorage,
  CommunityGroupDmReadItemSchema,
  CommunityMemberRelationSchema,
  CommunityResourceProfileSchema,
  formatHandle,
  isHiddenServerBotRow,
  parseCommunityUserCardRead,
  parseNameAndTag,
  projectActorFields,
  projectCliMember,
  projectCommunityResourceProfile,
  projectPendingFriendCard,
  projectServerActorBadge,
  scopeForChannel,
  type ActorVisibilityScope,
  type AlookPageWriterSummary,
  type CommunityCliServerMember,
  type CommunityDmConversationItem,
  type CommunityGroupDmReadItem,
  type CommunityResourceProfile,
  type FriendCard,
} from "@alook/shared"
import { queries, type Database } from "@alook/shared/db"
import { stripViewerHiddenEmbeds } from "./message-payload"

interface ApiMemberRow {
  id: string
  userId: string
  role: string | null
  userName: string | null
  userImage: string | null
  userAvatarVersion: number
  discriminator: string | null
  statusEmoji: string | null
  statusText: string | null
  userIsBot?: boolean
  userOwnerUserId?: string | null
  ownerHideMyBots?: boolean | null
}

type ApiMappedMember = Pick<
  CommunityResourceProfile,
  "name" | "discriminator" | "avatar" | "avatarVersion"
> &
  Required<Pick<CommunityResourceProfile, "statusEmoji" | "statusText">> & {
    id: string
    userId: string
    status: "online" | "offline"
    sub: string
    role: string
    kind: "human" | "bot"
    isCreator?: boolean
    source?: string
    isBot?: true
    ownerUserId?: string
  }

type HiddenCandidate = { id: string; isBot?: boolean | null; ownerUserId?: string | null }
type GroupDmRow = Awaited<ReturnType<typeof queries.communityGroupDm.listGroupDMs>>[number] & { preview?: string }
type DmRow = Awaited<ReturnType<typeof queries.communityDm.listDMs>>[number]
type PublicViewerProfile = NonNullable<Awaited<ReturnType<typeof queries.communityUserProfile.getPublicProfileForViewer>>>
type OnlineSetInput = ReadonlySet<string> | Promise<ReadonlySet<string>>

function scopeCacheKey(scope: ActorVisibilityScope): string {
  switch (scope.kind) {
    case "server":
      return `server:${scope.serverId}:${scope.revealToOwner ? (scope.viewerId ?? "") : ""}`
    case "broadcast_server":
      return `bserver:${scope.serverId}`
    case "broadcast_group_dm":
      return "bgdm"
    case "group_dm":
      return `gdm:${scope.viewerId}`
    case "dm":
      return `dm:${scope.viewerId}`
    case "viewer":
      return `viewer:${scope.viewerId}:${scope.alwaysHideNonFriends ? "1" : "0"}`
    case "owner_self":
      return `owner:${scope.ownerUserId}`
    default:
      return "bgdm"
  }
}

export function projectMemberJoinMember(row: {
  id: string
  userId: string
  name: string
  discriminator: string
  image: string | null
  avatarVersion: number
  role: string
  joinedAt: string
  isBot?: boolean | null
  ownerHideMyBots?: boolean | null
}) {
  const badge = projectServerActorBadge({
    id: row.userId,
    image: row.image,
    avatarVersion: row.avatarVersion,
    isBot: row.isBot,
    ownerHideMyBots: row.ownerHideMyBots,
  })
  return {
    id: row.id,
    userId: row.userId,
    name: row.name,
    discriminator: row.discriminator,
    avatar: badge.avatar,
    avatarVersion: row.avatarVersion,
    role: row.role,
    joinedAt: row.joinedAt,
    kind: badge.kind,
  }
}

export function projectServerCliMembers(
  rows: readonly {
    userId: string
    userName: string | null
    discriminator: string | null
    role: string | null
    userIsBot?: boolean | null
    ownerHideMyBots?: boolean | null
    statusEmoji: string | null
    statusText: string | null
  }[],
  onlineSet: ReadonlySet<string>,
): CommunityCliServerMember[] {
  return rows.map((row) =>
    projectCliMember(
      {
        id: row.userId,
        name: row.userName,
        discriminator: row.discriminator,
        role: row.role,
        isBot: row.userIsBot,
        statusEmoji: row.statusEmoji,
        statusText: row.statusText,
      },
      onlineSet.has(row.userId),
      row.userIsBot === true && !isHiddenServerBotRow(row),
    ),
  )
}

function serializeGroupDmConversation(
  row: GroupDmRow,
  viewerId: string,
  hiddenBotIds: ReadonlySet<string>,
  opts?: { lastUnreadSeq?: number; pinnedAt?: string | null },
): CommunityGroupDmReadItem {
  return CommunityGroupDmReadItemSchema.parse({
    kind: "group_dm",
    id: row.id,
    channel: communityChannelResourceFromStorage(row.channel),
    name: row.channel.name ?? null,
    creatorId: row.channel.creatorId ?? null,
    memberCount: row.memberCount,
    memberPreviews: row.memberPreviews.map((m) =>
      projectCommunityResourceProfile({
        id: m.userId,
        name: m.name,
        discriminator: m.discriminator,
        image: m.image,
        avatarVersion: m.avatarVersion,
        isBot: m.isBot,
        revealBot: m.isBot === true && !hiddenBotIds.has(m.userId),
        ownerUserId: m.ownerUserId,
        viewerId,
        statusEmoji: m.statusEmoji,
        statusText: m.statusText,
        includeStatus: true,
      }),
    ),
    preview: row.preview ?? "",
    activityAt: row.lastMessageAt ?? row.createdAt,
    ...(opts?.pinnedAt !== undefined ? { pinnedAt: opts.pinnedAt } : {}),
    unread: opts?.lastUnreadSeq !== undefined,
    ...(opts?.lastUnreadSeq !== undefined ? { lastUnreadSeq: opts.lastUnreadSeq } : {}),
  })
}

export function createActorEgress(db: Database, viewerId: string) {
  const hiddenCache = new Map<string, boolean>()
  let viewerServerIdsPromise: Promise<string[]> | undefined
  const getViewerServerIds = () =>
    (viewerServerIdsPromise ??= queries.communityMember.listMemberServerIds(db, viewerId))

  const resolveHidden = async (
    scope: ActorVisibilityScope,
    candidates: readonly HiddenCandidate[],
  ): Promise<Set<string>> => {
    const prefix = `${scopeCacheKey(scope)}\u0000`
    const hidden = new Set<string>()
    const missing: HiddenCandidate[] = []
    for (const c of candidates) {
      if (c.isBot !== true) continue
      const cached = hiddenCache.get(`${prefix}${c.id}`)
      if (cached !== undefined) {
        if (cached) hidden.add(c.id)
      } else {
        missing.push(c)
      }
    }
    if (missing.length > 0) {
      const effectiveScope =
        scope.kind === "viewer" && !scope.alwaysHideNonFriends && !scope.preloadedViewerServerIds && viewerServerIdsPromise
          ? { ...scope, preloadedViewerServerIds: await viewerServerIdsPromise }
          : scope
      const resolved = await queries.communityUserProfile.resolveHiddenBotIds(db, effectiveScope, missing)
      for (const c of missing) {
        const isHidden = resolved.has(c.id)
        hiddenCache.set(`${prefix}${c.id}`, isHidden)
        if (isHidden) hidden.add(c.id)
      }
    }
    return hidden
  }

  const resolveHiddenByUserIds = async (
    scope: ActorVisibilityScope,
    userIds: readonly string[],
  ): Promise<Set<string>> => {
    const uniqueIds = [...new Set(userIds.filter((id) => id.length > 0))]
    if (uniqueIds.length === 0) return new Set()
    const prefix = `${scopeCacheKey(scope)}\u0000`
    const hidden = new Set<string>()
    const uncached: string[] = []
    for (const id of uniqueIds) {
      const cached = hiddenCache.get(`${prefix}${id}`)
      if (cached !== undefined) {
        if (cached) hidden.add(id)
      } else {
        uncached.push(id)
      }
    }
    if (uncached.length > 0) {
      const rows = await queries.user.getUsersByIdsInternal(db, uncached)
      const botCandidates = rows
        .filter((r) => r.isBot === true)
        .map((r) => ({ id: r.id, isBot: true, ownerUserId: r.ownerUserId }))
      const resolved = botCandidates.length > 0 ? await resolveHidden(scope, botCandidates) : new Set<string>()
      for (const id of uncached) {
        const isHidden = resolved.has(id)
        hiddenCache.set(`${prefix}${id}`, isHidden)
        if (isHidden) hidden.add(id)
      }
    }
    return hidden
  }

  const isBotHidden = async (scope: ActorVisibilityScope, candidate: HiddenCandidate): Promise<boolean> =>
    candidate.isBot === true && (await resolveHidden(scope, [candidate])).has(candidate.id)

  const isBotHiddenById = async (scope: ActorVisibilityScope, botId: string): Promise<boolean> =>
    Boolean(botId) && (await resolveHiddenByUserIds(scope, [botId])).has(botId)

  return {
    viewerId,
    resolveHidden,
    resolveHiddenByUserIds,
    isBotHidden,
    isBotHiddenById,
    projectServerMember(
      row: ApiMemberRow,
      opts?: { botGating?: boolean; isCreator?: boolean; source?: string },
    ): ApiMappedMember {
      const projected = projectActorFields({
        id: row.userId,
        isBot: row.userIsBot,
        revealBot: row.userIsBot === true && !isHiddenServerBotRow(row),
        image: row.userImage,
        avatarVersion: row.userAvatarVersion,
        statusEmoji: row.statusEmoji,
        statusText: row.statusText,
        ownerUserId: row.userOwnerUserId,
        viewerId,
      })
      const isOwnBot = Boolean(opts?.botGating) && projected.ownedByViewer === true
      return {
        id: row.id,
        userId: row.userId,
        name: CommunityResourceProfileSchema.shape.name.parse(row.userName),
        discriminator: CommunityResourceProfileSchema.shape.discriminator.parse(row.discriminator),
        avatar: projected.avatar,
        avatarVersion: row.userAvatarVersion,
        status: row.userId === viewerId ? "online" : "offline",
        sub: "",
        role: row.role ?? "member",
        kind: projected.kind,
        statusEmoji: projected.statusEmoji,
        statusText: projected.statusText,
        ...(opts?.isCreator !== undefined ? { isCreator: opts.isCreator } : {}),
        ...(opts?.source !== undefined ? { source: opts.source } : {}),
        ...(isOwnBot ? { isBot: true as const, ownerUserId: projected.ownerUserId! } : {}),
      }
    },
    projectChannelActor(row: {
      userId: string
      name: string
      discriminator: string
      image: string | null
      avatarVersion: number | null
      role: string | null
      isBot: boolean | null
      ownerUserId: string | null
      ownerHideMyBots: boolean | null
      addedBy: string | null
      addedAt: string
    }) {
      const badge = projectServerActorBadge(
        { id: row.userId, image: row.image, avatarVersion: row.avatarVersion, isBot: row.isBot, ownerUserId: row.ownerUserId, ownerHideMyBots: row.ownerHideMyBots },
        { revealToOwnerViewerId: viewerId },
      )
      return {
        userId: row.userId,
        name: row.name,
        discriminator: row.discriminator,
        avatar: badge.avatar ?? "",
        avatarVersion: row.avatarVersion ?? 0,
        role: row.role,
        kind: badge.kind,
        addedBy: row.addedBy,
        addedAt: row.addedAt,
      }
    },
    projectServerBan(
      row: {
        userId: string
        name: string | null
        discriminator: string | null
        image: string | null
        avatarVersion: number | null
        isBot?: boolean | null
        userIsBot?: boolean | null
        ownerHideMyBots?: boolean | null
        reason: string | null
        bannedBy: string | null
        bannedByName?: string | null
        createdAt: string
      },
      opts?: { hiddenOverride?: boolean },
    ) {
      const badge = projectServerActorBadge(
        { id: row.userId, image: row.image, avatarVersion: row.avatarVersion, isBot: row.isBot, userIsBot: row.userIsBot, ownerHideMyBots: row.ownerHideMyBots },
        opts?.hiddenOverride !== undefined ? { hiddenOverride: opts.hiddenOverride } : undefined,
      )
      return {
        userId: row.userId,
        name: row.name ?? "Deleted user",
        discriminator: row.discriminator ?? "0000",
        avatar: badge.avatar,
        avatarVersion: row.avatarVersion ?? 0,
        isBot: badge.isBot,
        reason: row.reason,
        bannedBy: row.bannedBy,
        ...(row.bannedByName !== undefined ? { bannedByName: row.bannedByName ?? "Deleted user" } : {}),
        createdAt: row.createdAt,
      }
    },
    async projectCliGroupMembers(
      rows: readonly {
        id: string
        name: string | null
        discriminator: string | null
        role?: string | null
        isBot?: boolean | null
        ownerUserId?: string | null
        statusEmoji: string | null
        statusText: string | null
      }[],
      onlineSetOrPromise: OnlineSetInput,
    ): Promise<CommunityCliServerMember[]> {
      const [onlineSet, hiddenBotIds] = await Promise.all([
        Promise.resolve(onlineSetOrPromise),
        resolveHidden({ kind: "group_dm", viewerId }, rows),
      ])
      return rows.map((row) =>
        projectCliMember(row, onlineSet.has(row.id), row.isBot === true && !hiddenBotIds.has(row.id)),
      )
    },
    async projectPendingFriendCards(
      rows: readonly {
        peerUserId: string
        name: string
        discriminator: string | null
        aboutMe?: string | null
        statusEmoji?: string | null
        statusText?: string | null
      }[],
      onlineSetOrPromise: OnlineSetInput,
    ): Promise<FriendCard[]> {
      const [onlineSet, hiddenBotIds] = await Promise.all([
        Promise.resolve(onlineSetOrPromise),
        resolveHiddenByUserIds(
          { kind: "viewer", viewerId, alwaysHideNonFriends: true },
          rows.map((r) => r.peerUserId),
        ),
      ])
      return rows.map((row) =>
        projectPendingFriendCard(row, onlineSet.has(row.peerUserId), hiddenBotIds.has(row.peerUserId)),
      )
    },
    async projectChannelMemberProfiles(input: {
      channel: { serverId: string | null; type: string }
      users: readonly {
        id: string
        name: string
        discriminator: string
        image: string | null
        avatarVersion: number
        isBot?: boolean
        ownerUserId?: string | null
      }[]
      memberByUser: ReadonlyMap<
        string,
        {
          userIsBot?: boolean
          userOwnerUserId?: string | null
          ownerHideMyBots?: boolean | null
          statusEmoji: string | null
          statusText: string | null
        }
      >
      userProfileByUser: ReadonlyMap<string, { statusEmoji: string | null; statusText: string | null }>
    }): Promise<CommunityResourceProfile[]> {
      const scope = scopeForChannel(viewerId, input.channel)
      const hiddenGroupBotIds =
        scope.kind !== "server"
          ? await resolveHidden(scope, input.users)
          : new Set<string>()
      return input.users.map((row) => {
        const serverMember = input.memberByUser.get(row.id)
        const userProfile = input.userProfileByUser.get(row.id)
        const isBot =
          scope.kind === "server"
            ? Boolean(serverMember?.userIsBot || row.isBot === true)
            : row.isBot === true
        const revealBot =
          scope.kind === "server"
            ? Boolean(serverMember?.userIsBot && !isHiddenServerBotRow(serverMember))
            : isBot && !hiddenGroupBotIds.has(row.id)
        const ownerUserId =
          scope.kind === "server"
            ? (serverMember?.userOwnerUserId ?? row.ownerUserId ?? null)
            : (row.ownerUserId ?? null)
        return projectCommunityResourceProfile({
          id: row.id,
          name: row.name,
          discriminator: row.discriminator,
          image: row.image,
          avatarVersion: row.avatarVersion,
          isBot,
          revealBot,
          ownerUserId,
          viewerId,
          statusEmoji: serverMember ? serverMember.statusEmoji : (userProfile?.statusEmoji ?? null),
          statusText: serverMember ? serverMember.statusText : (userProfile?.statusText ?? null),
          includeStatus: Boolean(serverMember || !input.channel.serverId),
        })
      })
    },
    async projectDmAndGroupConversations(input: {
      dmRows: readonly DmRow[]
      groupRows: readonly GroupDmRow[]
      unreadByChannelId: ReadonlyMap<string, number>
      unreadGroupByChannelId: ReadonlyMap<string, number>
      pinnedAtByChannelId: ReadonlyMap<string, string>
      sidechatDmIds?: ReadonlySet<string>
    }): Promise<CommunityDmConversationItem[]> {
      const hiddenBotIds = await resolveHidden({ kind: "group_dm", viewerId }, [
        ...input.dmRows.map((r) => ({ id: r.otherUserId, isBot: r.otherUserIsBot, ownerUserId: r.otherUserOwnerUserId })),
        ...input.groupRows.flatMap((g) => g.memberPreviews.map((m) => ({ id: m.userId, isBot: m.isBot, ownerUserId: m.ownerUserId }))),
      ])
      const dmConversations: CommunityDmConversationItem[] = input.dmRows.map((r) => ({
        id: r.id,
        channel: communityChannelResourceFromStorage(r.channel),
        profile: projectCommunityResourceProfile({
          id: r.otherUserId,
          name: r.otherUserName,
          discriminator: r.otherUserDiscriminator,
          image: r.otherUserImage,
          avatarVersion: r.otherUserAvatarVersion,
          isBot: r.otherUserIsBot,
          revealBot: r.otherUserIsBot === true && !hiddenBotIds.has(r.otherUserId),
          ownerUserId: r.otherUserOwnerUserId,
          viewerId,
          statusEmoji: r.otherUserStatusEmoji,
          statusText: r.otherUserStatusText,
          includeStatus: true,
        }),
        memberships: [
          CommunityMemberRelationSchema.parse({ channelId: r.id, userId: viewerId, relation: "access", source: r.selfSource, isCreator: r.channel?.creatorId === viewerId, role: null, memberId: null }),
          CommunityMemberRelationSchema.parse({ channelId: r.id, userId: r.otherUserId, relation: "access", source: r.peerSource, isCreator: r.channel?.creatorId === r.otherUserId, role: null, memberId: null }),
        ],
        userId: r.otherUserId,
        preview: "",
        activityAt: r.lastMessageAt ?? r.createdAt,
        pinnedAt: input.pinnedAtByChannelId.get(r.id) ?? null,
        unread: input.unreadByChannelId.has(r.id),
        ...(input.unreadByChannelId.has(r.id) ? { lastUnreadSeq: input.unreadByChannelId.get(r.id) } : {}),
        ...(input.sidechatDmIds?.has(r.id) ? { hasSidechats: true } : {}),
      }))
      return [
        ...dmConversations,
        ...input.groupRows.map((g) =>
          serializeGroupDmConversation(g, viewerId, hiddenBotIds, {
            lastUnreadSeq: input.unreadGroupByChannelId.get(g.id),
            pinnedAt: input.pinnedAtByChannelId.get(g.id) ?? null,
          }),
        ),
      ]
    },
    async projectGroupDmConversation(row: GroupDmRow, opts?: { lastUnreadSeq?: number; pinnedAt?: string | null }) {
      const hiddenBotIds = await resolveHidden(
        { kind: "group_dm", viewerId },
        row.memberPreviews.map((m) => ({ id: m.userId, isBot: m.isBot, ownerUserId: m.ownerUserId })),
      )
      return serializeGroupDmConversation(row, viewerId, hiddenBotIds, opts)
    },
    async projectUserCard(
      profile: PublicViewerProfile,
      opts: {
        serverId: string | null
        includeRuntime: boolean
        preloadedServerIds?: { viewerServerIds: string[]; targetServerIds: string[] }
      },
    ) {
      const [viewerServerIds, targetServerIds] = opts.preloadedServerIds
        ? [opts.preloadedServerIds.viewerServerIds, opts.preloadedServerIds.targetServerIds]
        : await Promise.all([
            getViewerServerIds(),
            queries.communityMember.listMemberServerIds(db, profile.id),
          ])
      const viewerSet = new Set(viewerServerIds)
      const targetSet = new Set(targetServerIds)
      const mutualServers = targetServerIds.filter((sid) => viewerSet.has(sid)).length
      let hidden = false
      if (profile.identity.kind === "bot" && !profile.identity.ownedByViewer && profile.id !== viewerId) {
        hidden = opts.serverId && (!viewerSet.has(opts.serverId) || !targetSet.has(opts.serverId))
          ? true
          : await isBotHidden(
              opts.serverId
                ? { kind: "server", serverId: opts.serverId, viewerId, revealToOwner: true }
                : { kind: "viewer", viewerId, preloadedViewerServerIds: viewerServerIds },
              { id: profile.id, isBot: true, ownerUserId: profile.identity.ownerProfile.id },
            )
      }
      const projected = projectActorFields({
        id: profile.id,
        isBot: profile.identity.kind === "bot",
        revealBot: profile.identity.kind === "bot" && !hidden,
        image: profile.image,
        avatarVersion: profile.avatarVersion,
        aboutMe: profile.aboutMe,
        bannerColor: profile.bannerColor,
        statusEmoji: profile.statusEmoji,
        statusText: profile.statusText,
      })
      const identity = projected.isBot && profile.identity.kind === "bot"
        ? opts.includeRuntime
          ? profile.identity
          : { kind: "bot" as const, ownerProfile: profile.identity.ownerProfile, ownedByViewer: profile.identity.ownedByViewer }
        : ({ kind: "human" as const })
      return parseCommunityUserCardRead(
        {
          id: profile.id,
          name: profile.name,
          discriminator: profile.discriminator,
          image: projected.avatar,
          avatarVersion: profile.avatarVersion,
          aboutMe: projected.aboutMe,
          bannerColor: projected.bannerColor,
          mutualServers,
          statusEmoji: projected.statusEmoji,
          statusText: projected.statusText,
          ...identity,
        },
        profile.id,
        viewerId,
      )
    },
    async projectCommittedMessageProfiles(input: {
      channel: { serverId?: string | null; type?: string | null; creatorId?: string | null }
      parentChannelType?: string | null
      authorId: string
      authorResourceProfile?: CommunityResourceProfile
      requiredProfileIds: readonly string[]
      contentUserIds: readonly string[]
    }): Promise<CommunityResourceProfile[]> {
      if (input.requiredProfileIds.length === 0) return []
      const { channel, authorResourceProfile, requiredProfileIds, contentUserIds } = input
      const isOneToOneDmScope =
        !channel.serverId
        && (channel.type === "dm"
          || (channel.type === "thread" && input.parentChannelType === "dm"))
      const nonDmBroadcastScope = (): ActorVisibilityScope =>
        channel.serverId
          ? { kind: "broadcast_server", serverId: channel.serverId }
          : { kind: "broadcast_group_dm" }

      if (
        authorResourceProfile
        && requiredProfileIds.length === 1
        && requiredProfileIds[0] === authorResourceProfile.id
      ) {
        if (authorResourceProfile.kind !== "bot") {
          return [
            projectCommunityResourceProfile({
              id: authorResourceProfile.id,
              name: authorResourceProfile.name,
              discriminator: authorResourceProfile.discriminator,
              image: authorResourceProfile.avatar,
              avatarVersion: authorResourceProfile.avatarVersion,
              isBot: false,
              revealBot: false,
              aboutMe: authorResourceProfile.aboutMe ?? null,
              bannerColor: authorResourceProfile.bannerColor ?? null,
              statusEmoji: authorResourceProfile.statusEmoji ?? null,
              statusText: authorResourceProfile.statusText ?? null,
              includeProfileFields: true,
            }),
          ]
        }
        let fastScope: ActorVisibilityScope
        if (isOneToOneDmScope) {
          const dmPeerId =
            contentUserIds.length <= 2
              ? contentUserIds.find((id) => id !== input.authorId)
              : undefined
          fastScope = dmPeerId ? { kind: "dm", viewerId: dmPeerId } : { kind: "broadcast_group_dm" }
        } else {
          fastScope = nonDmBroadcastScope()
        }
        const hidden = await isBotHidden(fastScope, {
          id: authorResourceProfile.id,
          isBot: true,
          ownerUserId: authorResourceProfile.ownerUserId,
        })
        if (!hidden) return [authorResourceProfile]
        return [
          projectCommunityResourceProfile({
            id: authorResourceProfile.id,
            name: authorResourceProfile.name,
            discriminator: authorResourceProfile.discriminator,
            image: authorResourceProfile.avatar,
            avatarVersion: authorResourceProfile.avatarVersion,
            isBot: true,
            revealBot: false,
            bannerColor: authorResourceProfile.bannerColor ?? null,
            includeProfileFields: true,
          }),
        ]
      }

      if (isOneToOneDmScope) {
        const uniqueFetchIds = [...new Set([...requiredProfileIds, ...contentUserIds])]
        const rows = await queries.communityUserProfile.buildResourceProfilesQuery(db, uniqueFetchIds, null)
        const contentSet = new Set(contentUserIds)
        const participantRows = rows.filter((row) => contentSet.has(row.id))
        const humanParticipants = participantRows.filter((row) => !row.isBot)
        const dmScope: ActorVisibilityScope =
          participantRows.length === contentSet.size && humanParticipants.length === 1
            ? { kind: "dm", viewerId: humanParticipants[0]!.id }
            : { kind: "broadcast_group_dm" }
        const requiredSet = new Set(requiredProfileIds)
        const requiredRows = rows.filter((row) => requiredSet.has(row.id))
        return queries.communityUserProfile.resolveAndParseResourceProfiles(db, requiredRows, dmScope)
      }

      return queries.communityUserProfile.getResourceProfiles(db, requiredProfileIds, nonDmBroadcastScope())
    },
    async projectBatchMessages<
      T extends {
        authorId: string
        authorImage: string | null
        authorAvatarVersion?: number | null
        authorEmail?: string | null
        authorIsBot?: boolean | null
        authorOwnerUserId?: string | null
        clientNonce?: string | null
        embeds?: unknown
      },
    >(scope: ActorVisibilityScope, rows: readonly T[]) {
      const botCandidates = rows
        .filter((r) => r.authorIsBot === true)
        .map((r) => ({ id: r.authorId, isBot: true, ownerUserId: r.authorOwnerUserId ?? null }))
      const hiddenBotIds = botCandidates.length > 0 ? await resolveHidden(scope, botCandidates) : new Set<string>()
      return rows.map((row) => {
        const isHidden = hiddenBotIds.has(row.authorId)
        const {
          authorEmail: _e,
          authorIsBot: _b,
          authorOwnerUserId: _o,
          ...rest
        } = row
        const filteredEmbeds = Array.isArray(rest.embeds)
          ? stripViewerHiddenEmbeds(rest.embeds, true)
          : rest.embeds
        const rawNonce = rest.clientNonce
        const safeNonce =
          !isHidden
          && row.authorId === viewerId
          && typeof rawNonce === "string"
          && !rawNonce.startsWith("srv:")
            ? rawNonce
            : null
        return {
          ...rest,
          ...(rest.clientNonce !== undefined ? { clientNonce: safeNonce } : {}),
          ...(rest.embeds !== undefined ? { embeds: filteredEmbeds } : {}),
          authorImage: canonicalCommunityUserImage(
            row.authorId,
            row.authorImage,
            row.authorAvatarVersion ?? 0,
          ),
        }
      })
    },
    projectBatchThreadParticipants<
      T extends {
        userId: string
        userImage: string | null
        userAvatarVersion: number
        userIsBot?: boolean | null
        userOwnerUserId?: string | null
      },
    >(rows: readonly T[]) {
      return rows.map((row) => {
        const { userIsBot: _b, userOwnerUserId: _o, ...rest } = row
        return {
          ...rest,
          userImage: canonicalCommunityUserImage(row.userId, row.userImage, row.userAvatarVersion),
        }
      })
    },
    async projectPageWriters(
      rows: readonly {
        userId: string
        name: string
        discriminator: string
        image: string | null
        avatarVersion: number
        isBot: boolean
        ownerUserId: string | null
        createdAt: string
      }[],
    ): Promise<AlookPageWriterSummary[]> {
      const botCandidates = rows
        .filter((r) => r.isBot)
        .map((r) => ({ id: r.userId, isBot: true, ownerUserId: r.ownerUserId }))
      const hiddenBotIds = botCandidates.length > 0
        ? await resolveHidden({ kind: "viewer", viewerId }, botCandidates)
        : new Set<string>()
      return rows.map((r) => {
        const projected = projectActorFields({
          id: r.userId,
          isBot: r.isBot,
          revealBot: r.isBot && !hiddenBotIds.has(r.userId),
          image: r.image,
          avatarVersion: r.avatarVersion,
          ownerUserId: r.ownerUserId,
          viewerId,
        })
        return {
          userId: r.userId,
          handle: formatHandle(r.name, r.discriminator),
          displayName: r.name,
          avatarUrl: projected.avatar,
          isBot: projected.isBot,
          createdAt: r.createdAt,
        }
      })
    },
    async resolvePageWriterHandle(
      rawHandle: string,
      pageOwnerUserId: string,
    ): Promise<{ id: string; ownerUserId: string | null } | null> {
      const parsed = parseNameAndTag(rawHandle.trim().replace(/^@/, ""))
      if (!parsed) return null
      const [user] = await queries.user.getUsersByHandlesInternal(db, [parsed])
      if (!user) return null
      if (user.id === pageOwnerUserId || user.ownerUserId === pageOwnerUserId) {
        return { id: user.id, ownerUserId: user.ownerUserId }
      }
      const scopeUserIds = viewerId === pageOwnerUserId ? [viewerId] : [viewerId, pageOwnerUserId]
      const [friendRel, serverIdsByUser, sharedDm] = await Promise.all([
        queries.communityFriendship.checkFriendshipRelationsBatch(db, user.id, scopeUserIds),
        queries.communityMember.listServerIdsForUsers(db, [...scopeUserIds, user.id]),
        queries.communityDm.hasSharedDmOrGroupDm(db, scopeUserIds, user.id),
      ])
      if (friendRel.blockedTargetIds.size > 0) return null
      const targetServers = new Set(serverIdsByUser.get(user.id) ?? [])
      const sharesServer = targetServers.size > 0
        && scopeUserIds.some((id) => (serverIdsByUser.get(id) ?? []).some((srv) => targetServers.has(srv)))
      if (friendRel.acceptedTargetIds.size === 0 && !sharesServer && !sharedDm) {
        return null
      }
      return { id: user.id, ownerUserId: user.ownerUserId }
    },
  }
}

export type ActorEgressGateway = ReturnType<typeof createActorEgress>

interface ActorEgressContext {
  get(key: "actorEgress"): ActorEgressGateway | undefined
  get(key: "humanAuth"): { userId: string } | undefined
  get(key: "actor"): { userId: string } | undefined
  set(key: "actorEgress", value: ActorEgressGateway): void
}

export function getActorEgress(c: ActorEgressContext, db: Database, viewerIdOverride?: string): ActorEgressGateway {
  const viewerId = viewerIdOverride ?? c.get("humanAuth")?.userId ?? c.get("actor")?.userId ?? ""
  const existing = c.get("actorEgress")
  if (existing && existing.viewerId === viewerId) return existing
  const gateway = createActorEgress(db, viewerId)
  c.set("actorEgress", gateway)
  return gateway
}
