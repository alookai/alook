import {
  canonicalCommunityUserImage,
  createLogger,
  projectSplitBotProfileEvents,
  runBoundedTasks,
  WS_EVENTS,
  type CommunityBotFollowUpdate,
  type CommunityWsEvent,
} from "@alook/shared"
import { queries, withD1Retry, type Database } from "@alook/shared/db"
import {
  broadcastCommunityDeliveries,
  broadcastToUser,
  broadcastToUsers,
  BULK_BROADCAST_MAX_ACTIVE,
  type ApiBroadcastDeps,
  type ApiCommunityUserDelivery,
} from "./broadcast"

const log = createLogger({ service: "api-community-fanout" })
const WORKERS_MAX_SIMULTANEOUS_CONNECTIONS = 6
const MEMBER_LEAVE_FANOUT_MAX_ACTIVE = Math.max(
  1,
  Math.floor(WORKERS_MAX_SIMULTANEOUS_CONNECTIONS / BULK_BROADCAST_MAX_ACTIVE),
)

export interface ApiFanoutDeps extends ApiBroadcastDeps {
  db: Database
}

type BroadcastableEvent = CommunityWsEvent & { type: string }

export function trackLifetime(deps: ApiBroadcastDeps, work: Promise<unknown>): void {
  if (!deps.executionCtx) return
  try {
    deps.executionCtx.waitUntil(work)
  } catch {
    // Non-CF test context
  }
}

async function getServerMemberUserIds(db: Database, serverId: string): Promise<string[]> {
  return withD1Retry(() => queries.communityMember.listMemberUserIds(db, serverId), {
    route: "fanout:server-members",
  })
}

async function getChannelRecipientUserIds(db: Database, channelId: string): Promise<string[]> {
  const retryRoute = {
    "channel-type": "fanout:channel-type",
    "thread-participants": "fanout:thread-participants",
    "dm-members": "fanout:dm-members",
    "scope-members": "fanout:scope-members",
    "readable-members": "fanout:readable-members",
  } as const
  return queries.communityMembersResolver.resolveChannelContentRecipientUserIds(
    db,
    channelId,
    (phase, query) => withD1Retry(query, { route: retryRoute[phase] }),
  )
}

async function broadcastToRecipients(
  deps: ApiBroadcastDeps,
  userIds: string[],
  event: BroadcastableEvent,
): Promise<void> {
  if (userIds.length === 0) return
  try {
    await broadcastToUsers(deps, userIds, event)
  } catch (err) {
    log.warn("broadcast_to_recipients_failed", {
      recipientCount: userIds.length,
      type: event.type,
      err: String(err),
    })
  }
}

export function fanOutToChannel(
  deps: ApiFanoutDeps,
  channelId: string,
  event: BroadcastableEvent,
  opts?: { recipients?: string[] },
): Promise<void> {
  const work = (async () => {
    try {
      const userIds = opts?.recipients ?? (await getChannelRecipientUserIds(deps.db, channelId))
      await broadcastToRecipients(deps, userIds, event)
    } catch (err) {
      log.warn("fanout_to_channel_failed", {
        eventType: event.type,
        targetId: channelId,
        err: String(err),
      })
    }
  })()
  trackLifetime(deps, work)
  return work
}

export function fanOutToServerMembers(
  deps: ApiFanoutDeps,
  serverId: string,
  event: BroadcastableEvent,
): Promise<void> {
  const work = (async () => {
    try {
      const userIds = await getServerMemberUserIds(deps.db, serverId)
      await broadcastToRecipients(deps, userIds, event)
    } catch (err) {
      log.warn("fanout_to_server_members_failed", {
        eventType: event.type,
        targetId: serverId,
        err: String(err),
      })
    }
  })()
  trackLifetime(deps, work)
  return work
}

export function fanOutToServerAdminsAndCreator(
  deps: ApiFanoutDeps,
  serverId: string,
  creatorId: string,
  event: BroadcastableEvent,
): Promise<void> {
  const work = (async () => {
    try {
      const managerIds = await withD1Retry(
        () => queries.communityInvite.listServerManagerUserIds(deps.db, serverId),
        { route: "fanout:server-managers" },
      )
      await broadcastToRecipients(deps, [...new Set([...managerIds, creatorId])], event)
    } catch (err) {
      log.warn("fanout_to_server_admins_failed", {
        eventType: event.type,
        targetId: serverId,
        err: String(err),
      })
    }
  })()
  trackLifetime(deps, work)
  return work
}

export function fanOutToDM(
  deps: ApiFanoutDeps,
  channelId: string,
  event: BroadcastableEvent,
): Promise<void> {
  const work = (async () => {
    try {
      const userIds = await withD1Retry(
        () => queries.communityDm.listReadableDmMemberUserIds(deps.db, channelId),
        { route: "fanout:dm-members" },
      )
      await broadcastToRecipients(deps, userIds, event)
    } catch (err) {
      log.warn("fanout_to_dm_failed", {
        eventType: event.type,
        targetId: channelId,
        err: String(err),
      })
    }
  })()
  trackLifetime(deps, work)
  return work
}

export function fanOutToUsers(
  deps: ApiBroadcastDeps,
  userIds: string[],
  event: BroadcastableEvent,
): Promise<void> {
  const work = broadcastToRecipients(deps, userIds, event)
  trackLifetime(deps, work)
  return work
}

export function broadcastToUserSafe(
  deps: ApiBroadcastDeps,
  userId: string,
  event: BroadcastableEvent,
): Promise<void> {
  const work = (async () => {
    try {
      await broadcastToUser(deps, userId, event)
    } catch (err) {
      log.warn("broadcast_to_user_failed", {
        eventType: event.type,
        targetId: userId,
        err: String(err),
      })
    }
  })()
  trackLifetime(deps, work)
  return work
}

export function broadcastDeliveriesSafe(
  deps: ApiBroadcastDeps,
  deliveries: readonly ApiCommunityUserDelivery[],
): Promise<void> {
  if (deliveries.length === 0) return Promise.resolve()
  if (deliveries.length === 1) {
    const only = deliveries[0]!
    return broadcastToUserSafe(deps, only.userId, only.event)
  }
  const work = (async () => {
    try {
      await broadcastCommunityDeliveries(deps, deliveries)
    } catch (err) {
      log.warn("broadcast_deliveries_failed", {
        deliveryCount: deliveries.length,
        err: String(err),
      })
    }
  })()
  trackLifetime(deps, work)
  return work
}

export function broadcastReadStateRevisions(
  deps: ApiBroadcastDeps,
  revisions: ReadonlyArray<{ userId: string; revision: number }>,
): Promise<void> {
  if (revisions.length === 0) return Promise.resolve()
  return broadcastDeliveriesSafe(
    deps,
    revisions.map((revision) => ({
      userId: revision.userId,
      event: {
        type: WS_EVENTS.READ_STATE_ADVANCED,
        revision: revision.revision,
        inboxChanged: true,
      },
    })),
  )
}

export function publishServerMemberLeaves(
  deps: ApiFanoutDeps,
  serverId: string,
  userIds: readonly string[],
): Promise<void> {
  const leaving = [...new Set(userIds)]
  if (leaving.length === 0) return Promise.resolve()
  const work = (async () => {
    const selfDeliveries: ApiCommunityUserDelivery[] = leaving.map((userId) => ({
      userId,
      event: { type: WS_EVENTS.MEMBER_LEAVE, serverId, userId },
    }))
    let remainingMembers: string[] = []
    try {
      remainingMembers = await getServerMemberUserIds(deps.db, serverId)
    } catch (err) {
      log.warn("publish_server_member_leaves_roster_failed", { serverId, err: String(err) })
    }
    const tasks: Array<() => Promise<void>> = [
      () => broadcastDeliveriesSafe(deps, selfDeliveries),
      ...(remainingMembers.length > 0
        ? leaving.map(
            (userId) => () =>
              fanOutToUsers(deps, remainingMembers, {
                type: WS_EVENTS.MEMBER_LEAVE,
                serverId,
                userId,
              }),
          )
        : []),
    ]
    await runBoundedTasks(tasks, MEMBER_LEAVE_FANOUT_MAX_ACTIVE)
  })()
  trackLifetime(deps, work)
  return work
}

export async function getProfileAudience(
  db: Database,
  userId: string,
  ownerUserId?: string | null,
  routePrefix = "fanout",
): Promise<string[]> {
  const [coMembers, friends, dmPeers, groupDmPeers] = await Promise.all([
    withD1Retry(() => queries.communityMember.getCoMemberUserIds(db, userId), {
      route: `${routePrefix}:co-members`,
    }),
    withD1Retry(() => queries.communityFriendship.getFriendUserIds(db, userId), {
      route: `${routePrefix}:friends`,
    }),
    withD1Retry(() => queries.communityDm.listDmPeerUserIds(db, userId), {
      route: `${routePrefix}:dm-peers`,
    }),
    withD1Retry(() => queries.communityDm.listGroupDmPeerUserIds(db, userId), {
      route: `${routePrefix}:group-dm-peers`,
    }),
  ])
  return [
    ...new Set([
      userId,
      ...coMembers,
      ...friends,
      ...dmPeers,
      ...groupDmPeers,
      ...(ownerUserId ? [ownerUserId] : []),
    ]),
  ]
}

export function fanOutIdentityUpdate(
  deps: ApiFanoutDeps,
  userId: string,
  avatar: string | null,
  avatarVersion: number,
  ownerUserId?: string | null,
): Promise<void> {
  const work = (async () => {
    try {
      const audience = await getProfileAudience(deps.db, userId, ownerUserId)
      await broadcastToRecipients(deps, audience, {
        type: WS_EVENTS.IDENTITY_UPDATE,
        userId,
        avatar,
        avatarVersion,
      })
    } catch (error) {
      log.warn("fanout_identity_update_failed", {
        subjectId: userId,
        errorCategory: error instanceof Error ? error.name : "NonError",
      })
    }
  })()
  trackLifetime(deps, work)
  return work
}

export async function splitBotProfileAudience(
  db: Database,
  botId: string,
  ownerUserId: string | null,
): Promise<{ visible: string[]; hiddenOnly: string[] }> {
  const [coMemberSplit, friends, groupDmPeers] = await Promise.all([
    withD1Retry(() => queries.communityMember.getBotCoMemberAudienceSplit(db, botId), {
      route: "fanout:bot-co-members-split",
    }),
    withD1Retry(() => queries.communityFriendship.getFriendUserIds(db, botId), {
      route: "fanout:friends",
    }),
    withD1Retry(() => queries.communityDm.listGroupDmPeerUserIds(db, botId), {
      route: "fanout:group-dm-peers",
    }),
  ])
  const visibleSet = new Set<string>([
    botId,
    ...coMemberSplit.visibleCoMembers,
    ...friends,
    ...(ownerUserId ? [ownerUserId] : []),
  ])
  const hiddenOnly = [
    ...new Set([...coMemberSplit.hiddenOnlyCoMembers, ...groupDmPeers]),
  ].filter((id) => !visibleSet.has(id))
  return { visible: [...visibleSet], hiddenOnly }
}

export async function broadcastSplitBotProfileUpdate(
  deps: ApiFanoutDeps,
  profile: {
    id: string
    name: string
    discriminator: string
    aboutMe: string
    bannerColor: string | null
    ownerUserId: string | null
    status?: { statusEmoji: string | null; statusText: string | null }
  },
  audience?: { visible: string[]; hiddenOnly: string[] },
): Promise<void> {
  const { visible, hiddenOnly } = audience
    ?? (await splitBotProfileAudience(deps.db, profile.id, profile.ownerUserId))
  const events = projectSplitBotProfileEvents(profile)
  await Promise.all([
    visible.length > 0
      ? broadcastToRecipients(deps, visible, events.visibleProfile)
      : Promise.resolve(),
    hiddenOnly.length > 0
      ? broadcastToRecipients(deps, hiddenOnly, events.hiddenProfile)
      : Promise.resolve(),
    events.visibleStatus && visible.length > 0
      ? broadcastToRecipients(deps, visible, events.visibleStatus)
      : Promise.resolve(),
    events.hiddenStatus && hiddenOnly.length > 0
      ? broadcastToRecipients(deps, hiddenOnly, events.hiddenStatus)
      : Promise.resolve(),
  ])
}

export async function fanOutStatusUpdate(
  deps: ApiFanoutDeps,
  userId: string,
  statusEmoji: string | null,
  statusText: string | null,
  ownerUserId?: string | null,
): Promise<void> {
  try {
    let audience: string[]
    if (ownerUserId) {
      const [visibleCoMembers, friends] = await Promise.all([
        withD1Retry(() => queries.communityMember.getVisibleBotCoMemberUserIds(deps.db, userId), {
          route: "fanout:visible-bot-co-members",
        }),
        withD1Retry(() => queries.communityFriendship.getFriendUserIds(deps.db, userId), {
          route: "fanout:friends",
        }),
      ])
      audience = [...new Set([userId, ownerUserId, ...visibleCoMembers, ...friends])]
    } else {
      audience = await getProfileAudience(deps.db, userId, ownerUserId)
    }
    await broadcastToRecipients(deps, audience, {
      type: WS_EVENTS.STATUS_UPDATE,
      userId,
      statusEmoji,
      statusText,
    })
  } catch (err) {
    log.warn("fanout_status_update_failed", { userId, err: String(err) })
  }
}

export async function fanOutProfileUpdate(
  deps: ApiFanoutDeps,
  profile: {
    id: string
    name: string
    discriminator: string
    aboutMe: string
    bannerColor: string | null
    identity:
      | { kind: "human" }
      | {
          kind: "bot"
          ownerProfile: { id: string }
        }
  },
): Promise<void> {
  try {
    const kind = profile.identity.kind
    const ownerUserId = kind === "bot" ? profile.identity.ownerProfile.id : null
    if (kind === "bot") {
      await broadcastSplitBotProfileUpdate(deps, {
        id: profile.id,
        name: profile.name,
        discriminator: profile.discriminator,
        aboutMe: profile.aboutMe,
        bannerColor: profile.bannerColor,
        ownerUserId,
      })
      return
    }
    const audience = await getProfileAudience(deps.db, profile.id, ownerUserId)
    await broadcastToRecipients(deps, audience, {
      type: WS_EVENTS.PROFILE_UPDATE,
      userId: profile.id,
      name: profile.name,
      discriminator: profile.discriminator,
      aboutMe: profile.aboutMe,
      bannerColor: profile.bannerColor,
      kind,
      ownerUserId,
    })
  } catch (err) {
    log.warn("fanout_profile_update_failed", { userId: profile.id, err: String(err) })
  }
}

export type DroppedBotFollow = {
  channelId: string
  serverId: string | null
  botId: string
  ownerUserId?: string | null
}

export type DroppedMessageMark = {
  userId: string
  channelId: string
  messageId: string
}

export function fanOutDroppedBotState(
  deps: ApiFanoutDeps,
  opts: {
    removedFollows?: readonly DroppedBotFollow[]
    removedMarks?: readonly DroppedMessageMark[]
  },
  updatedAt: string,
): Promise<void> {
  const follows = opts.removedFollows ?? []
  const marks = opts.removedMarks ?? []
  if (follows.length === 0 && marks.length === 0) return Promise.resolve()
  const work = (async () => {
    try {
      const followOwnerByBotId = new Map<string, string>()
      const markOwnerByBotId = new Map<string, string>()
      const lookupIds = new Set<string>()
      for (const follow of follows) {
        if (follow.ownerUserId) {
          followOwnerByBotId.set(follow.botId, follow.ownerUserId)
          markOwnerByBotId.set(follow.botId, follow.ownerUserId)
        } else {
          lookupIds.add(follow.botId)
        }
      }
      for (const mark of marks) {
        if (!markOwnerByBotId.has(mark.userId)) lookupIds.add(mark.userId)
      }
      if (lookupIds.size > 0) {
        const users = await queries.user.getUsersByIdsInternal(deps.db, [...lookupIds])
        for (const u of users) {
          if (!u.ownerUserId) continue
          followOwnerByBotId.set(u.id, u.ownerUserId)
          if (u.isBot) markOwnerByBotId.set(u.id, u.ownerUserId)
        }
      }
      const deliveries: ApiCommunityUserDelivery[] = []
      for (const follow of follows) {
        const ownerId = followOwnerByBotId.get(follow.botId)
        if (!ownerId) continue
        deliveries.push({
          userId: ownerId,
          event: {
            type: WS_EVENTS.BOT_FOLLOW_UPDATE,
            channelId: follow.channelId,
            serverId: follow.serverId,
            botId: follow.botId,
            state: "unfollowed",
            updatedAt,
          },
        })
      }
      const seenTaskKeys = new Set<string>()
      for (const mark of marks) {
        const ownerId = markOwnerByBotId.get(mark.userId)
        if (!ownerId) continue
        const key = `${ownerId}:${mark.userId}:${mark.messageId}`
        if (seenTaskKeys.has(key)) continue
        seenTaskKeys.add(key)
        deliveries.push({
          userId: ownerId,
          event: {
            type: WS_EVENTS.BOT_TASK_UPDATE,
            botId: mark.userId,
            channelId: mark.channelId,
            messageId: mark.messageId,
            state: "done",
            updatedAt,
          },
        })
      }
      if (deliveries.length > 0) {
        await broadcastDeliveriesSafe(deps, deliveries)
      }
    } catch (err) {
      log.warn("fanout_dropped_bot_state_failed", {
        follows: follows.length,
        marks: marks.length,
        err: String(err),
      })
    }
  })()
  trackLifetime(deps, work)
  return work
}

export function buildBotFollowUpdateEvent(args: {
  channelId: string
  serverId: string | null
  botId: string
  state: "following" | "unfollowed"
  updatedAt: string
  bot?: queries.communityBotFollow.FollowingBotPublicProfileRow | null
}): CommunityBotFollowUpdate {
  const bot = args.state === "following" && args.bot
    ? { name: args.bot.name, discriminator: args.bot.discriminator, avatar: canonicalCommunityUserImage(args.bot.id, args.bot.image, args.bot.avatarVersion) }
    : undefined
  return {
    type: WS_EVENTS.BOT_FOLLOW_UPDATE,
    channelId: args.channelId,
    serverId: args.serverId,
    botId: args.botId,
    state: args.state,
    updatedAt: args.updatedAt,
    ...(bot ? { bot } : {}),
  }
}

export async function fanoutServerMemberRemoval(
  deps: ApiFanoutDeps,
  opts: {
    serverId: string
    removedUserIds: string[]
    railChangedUserId?: string
    removedBotFollows: readonly DroppedBotFollow[]
    removedMarks?: readonly DroppedMessageMark[]
  },
): Promise<void> {
  const updatedAt = new Date().toISOString()
  const removedMarks = opts.removedMarks ?? []
  const hasDroppedBotState = opts.removedBotFollows.length > 0 || removedMarks.length > 0
  await runBoundedTasks([
    ...(opts.removedUserIds.length > 0
      ? [() => publishServerMemberLeaves(deps, opts.serverId, opts.removedUserIds)]
      : []),
    ...(opts.railChangedUserId
      ? [
          () =>
            broadcastToUserSafe(deps, opts.railChangedUserId!, {
              type: WS_EVENTS.SERVER_RAIL_CHANGED,
            }),
        ]
      : []),
    ...(hasDroppedBotState
      ? [
          () =>
            fanOutDroppedBotState(
              deps,
              {
                removedFollows: opts.removedBotFollows,
                removedMarks,
              },
              updatedAt,
            ),
        ]
      : []),
  ])
}
