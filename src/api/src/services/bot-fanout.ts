import { createLogger, WS_EVENTS } from "@alook/shared"
import { queries, withD1Retry, type Database } from "@alook/shared/db"
import { createActorEgress } from "./actor-egress"
import { broadcastToUsers } from "./broadcast"
import { syncOwnerScheduleAlarm } from "./daemon-im-audit"
import {
  broadcastDeliveriesSafe,
  broadcastSplitBotProfileUpdate,
  buildBotFollowUpdateEvent,
  fanOutToChannel,
  fanOutToServerMembers,
  fanOutToUsers,
  getProfileAudience,
  trackLifetime,
  type ApiFanoutDeps,
} from "./fanout"

const log = createLogger({ service: "api-community-bot-fanout" })

export function fanOutBotIdentityUpdate(
  deps: ApiFanoutDeps,
  userId: string,
  avatar: string | null,
  avatarVersion: number,
  ownerUserId?: string | null,
): Promise<void> {
  const work = (async () => {
    try {
      const audience = await getProfileAudience(deps.db, userId, ownerUserId, "bot-fanout")
      if (audience.length === 0) return
      await broadcastToUsers(deps, audience, {
        type: WS_EVENTS.IDENTITY_UPDATE,
        userId,
        avatar,
        avatarVersion,
      })
    } catch (error) {
      log.warn("fanout_bot_identity_update_failed", {
        subjectId: userId,
        errorCategory: error instanceof Error ? error.name : "NonError",
      })
    }
  })()
  trackLifetime(deps, work)
  return work
}

export async function fanOutBotProfileUpdate(
  deps: ApiFanoutDeps,
  profile: {
    id: string
    name: string
    discriminator: string
    aboutMe: string
    bannerColor: string | null
    ownerUserId: string
    status?: { statusEmoji: string | null; statusText: string | null }
  },
): Promise<void> {
  try {
    await broadcastSplitBotProfileUpdate(deps, profile)
  } catch (error) {
    log.warn("fanout_bot_profile_update_failed", {
      subjectId: profile.id,
      errorCategory: error instanceof Error ? error.name : "NonError",
    })
  }
}

/**
 * Server-scoped visibility fanout for `PATCH /servers/:id/my-preferences` (`hideMyBots` toggle):
 * queries `serverId` member IDs ONCE and fans out ONLY to that server's members,
 * avoiding cross-server/friend/DM fanout explosion.
 */
export async function fanOutServerBotVisibilityToggle(
  deps: ApiFanoutDeps,
  serverId: string,
  bots: readonly {
    id: string
    name: string
    discriminator: string
    aboutMe: string
    bannerColor: string | null
    ownerUserId: string
    status: { statusEmoji: string | null; statusText: string | null }
  }[],
  nextHide: boolean,
): Promise<void> {
  if (bots.length === 0) return
  try {
    const memberUserIds = await withD1Retry(
      () => queries.communityMember.listMemberUserIds(deps.db, serverId),
      { route: "bot-fanout:server-toggle-members" },
    )
    if (memberUserIds.length === 0) return
    await Promise.all(
      bots.map(async (bot) => {
        if (!nextHide) {
          await broadcastSplitBotProfileUpdate(deps, bot, {
            visible: memberUserIds,
            hiddenOnly: [],
          })
          return
        }
        const [friends, visibleCoMembers] = await Promise.all([
          withD1Retry(() => queries.communityFriendship.getFriendUserIds(deps.db, bot.id), {
            route: "bot-fanout:server-toggle-friends",
          }),
          withD1Retry(() => queries.communityMember.getVisibleBotCoMemberUserIds(deps.db, bot.id), {
            route: "bot-fanout:server-toggle-visible-comembers",
          }),
        ])
        const keepGlobalVisible = new Set<string>([
          bot.id,
          bot.ownerUserId,
          ...friends,
          ...visibleCoMembers,
        ])
        const hiddenOnly = memberUserIds.filter((uid) => !keepGlobalVisible.has(uid))
        const serverScopedOnly = memberUserIds.filter(
          (uid) => uid !== bot.id && uid !== bot.ownerUserId && keepGlobalVisible.has(uid),
        )
        await Promise.all([
          hiddenOnly.length > 0
            ? broadcastSplitBotProfileUpdate(deps, bot, { visible: [], hiddenOnly })
            : Promise.resolve(),
          serverScopedOnly.length > 0
            ? broadcastToUsers(deps, serverScopedOnly, {
                type: WS_EVENTS.MEMBER_UPDATE,
                serverId,
                memberId: "",
                userId: bot.id,
                changes: {},
              })
            : Promise.resolve(),
        ])
      }),
    )
  } catch (error) {
    log.warn("fanout_server_bot_visibility_toggle_failed", {
      serverId,
      count: bots.length,
      errorCategory: error instanceof Error ? error.name : "NonError",
    })
  }
}

export async function fanOutBotPresenceUpdate(
  deps: ApiFanoutDeps,
  userId: string,
  online: boolean,
  ownerUserId?: string | null,
): Promise<void> {
  try {
    const audience = await getProfileAudience(deps.db, userId, ownerUserId, "bot-fanout")
    if (audience.length === 0) return
    await broadcastToUsers(deps, audience, {
      type: WS_EVENTS.PRESENCE_UPDATE,
      userId,
      online,
    })
  } catch (err) {
    log.warn("fanout_bot_presence_update_failed", { userId, online, err: String(err) })
  }
}

export function fanOutMaskedBotProfileToViewerIfHidden(
  deps: ApiFanoutDeps,
  viewerId: string,
  botRef:
    | string
    | {
        id: string
        name: string
        discriminator: string
        isBot?: boolean | null
        ownerUserId: string | null
      },
): Promise<void> {
  const work = (async () => {
    try {
      const bot =
        typeof botRef === "string"
          ? await queries.user.getUserInternal(deps.db, botRef)
          : botRef
      if (!bot || bot.isBot !== true || bot.ownerUserId === viewerId) return
      const isHidden = await createActorEgress(deps.db, viewerId).isBotHidden(
        { kind: "viewer", viewerId },
        { id: bot.id, isBot: true, ownerUserId: bot.ownerUserId },
      )
      if (!isHidden) return
      const profile = await queries.communityUserProfile.getProfile(deps.db, bot.id)
      await broadcastSplitBotProfileUpdate(
        deps,
        {
          id: bot.id,
          name: bot.name,
          discriminator: bot.discriminator,
          aboutMe: "",
          bannerColor: profile?.bannerColor ?? null,
          ownerUserId: bot.ownerUserId,
          status: { statusEmoji: null, statusText: null },
        },
        { visible: [], hiddenOnly: [viewerId] },
      )
    } catch (error) {
      log.warn("fanout_masked_bot_profile_failed", {
        viewerId,
        subjectId: typeof botRef === "string" ? botRef : botRef.id,
        errorCategory: error instanceof Error ? error.name : "NonError",
      })
    }
  })()
  trackLifetime(deps, work)
  return work
}

export interface BotSoftDeleteSnapshot {
  priorMemberships: string[]
  priorFollows: Array<{ channelId: string; serverId: string | null }>
  priorGroupDmChannelIds: string[]
  priorDirectPeers: string[]
  priorScheduleEventIds: string[]
}

export async function snapshotBotSoftDeleteTargets(
  db: Database,
  botId: string,
  ownerId: string,
): Promise<BotSoftDeleteSnapshot> {
  const [
    priorMemberships,
    priorFollows,
    priorGroupDmChannelIds,
    directPeersByUser,
    priorScheduleEventIds,
  ] = await Promise.all([
    queries.communityBot.listBotServerMemberships(db, botId, ownerId),
    queries.communityBot.listBotChannelFollowTargets(db, botId, ownerId),
    queries.communityGroupDm.listGroupDmChannelIdsForUser(db, botId),
    queries.communityFriendship.listDirectPresencePeersForUsers(db, [botId]),
    queries.communityBot.listBotScheduleEventIds(db, botId, ownerId),
  ])
  const directPeerIds = directPeersByUser.get(botId)?.allPeerIds ?? []
  const priorDirectPeers = [...new Set([...directPeerIds, ownerId])].filter(
    (uid) => uid !== botId,
  )
  return {
    priorMemberships,
    priorFollows,
    priorGroupDmChannelIds,
    priorDirectPeers,
    priorScheduleEventIds,
  }
}

export function buildBotSoftDeleteFanoutTasks(
  deps: ApiFanoutDeps,
  input: { botId: string; ownerId: string; snapshot: BotSoftDeleteSnapshot },
): Array<() => Promise<unknown>> {
  const { botId, ownerId, snapshot } = input
  const followUpdatedAt = new Date().toISOString()
  const ownerDeliveries = [
    {
      userId: ownerId,
      event: { type: WS_EVENTS.BOT_RUNTIME_UPDATE, bots: [], removedBotIds: [botId] },
    },
    ...snapshot.priorFollows.map((follow) => ({
      userId: ownerId,
      event: {
        type: WS_EVENTS.BOT_FOLLOW_UPDATE,
        channelId: follow.channelId,
        serverId: follow.serverId,
        botId,
        state: "unfollowed" as const,
        updatedAt: followUpdatedAt,
      },
    })),
  ]
  const tasks: Array<() => Promise<unknown>> = [
    () => broadcastDeliveriesSafe(deps, ownerDeliveries),
    ...(snapshot.priorScheduleEventIds.length > 0
      ? [
          () =>
            syncOwnerScheduleAlarm(deps.env, ownerId, {
              eventId: snapshot.priorScheduleEventIds[0]!,
              eventIds: snapshot.priorScheduleEventIds,
              reason: "deleted",
            }),
        ]
      : []),
    ...snapshot.priorMemberships.map(
      (serverId) => () =>
        fanOutToServerMembers(deps, serverId, {
          type: WS_EVENTS.MEMBER_LEAVE,
          serverId,
          userId: botId,
        }),
    ),
    ...snapshot.priorGroupDmChannelIds.map(
      (channelId) => () =>
        fanOutToChannel(deps, channelId, {
          type: WS_EVENTS.CHANNEL_MEMBERSHIP_CHANGE,
          channelId,
          serverId: null,
          userId: botId,
          relation: "access",
          present: false,
        }),
    ),
  ]
  if (snapshot.priorDirectPeers.length > 0) {
    tasks.push(() =>
      fanOutToUsers(deps, snapshot.priorDirectPeers, {
        type: WS_EVENTS.PRESENCE_UPDATE,
        userId: botId,
        online: false,
      }),
    )
  }
  return tasks
}

export async function fanOutBotActivationFollowUpdates(
  deps: ApiFanoutDeps,
  input: {
    bot: {
      id: string
      name: string
      discriminator: string
      image: string | null
      avatarVersion: number
      ownerUserId: string
    }
    active: boolean
  },
): Promise<void> {
  const { bot, active } = input
  try {
    const followTargets = await queries.communityBot.listBotChannelFollowTargets(
      deps.db,
      bot.id,
      bot.ownerUserId,
    )
    if (followTargets.length === 0) return
    const updatedAt = new Date().toISOString()
    await broadcastDeliveriesSafe(
      deps,
      followTargets.map((target) => ({
        userId: bot.ownerUserId,
        event: buildBotFollowUpdateEvent({
          channelId: target.channelId,
          serverId: target.serverId,
          botId: bot.id,
          state: active ? "following" : "unfollowed",
          updatedAt,
          bot: active ? bot : undefined,
        }),
      })),
    )
  } catch (error) {
    log.warn("fanout_bot_activation_follow_failed", {
      botId: bot.id,
      ownerId: bot.ownerUserId,
      active,
      errorCategory: error instanceof Error ? error.name : "NonError",
    })
  }
}
