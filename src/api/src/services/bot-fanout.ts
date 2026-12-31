import {
  createLogger,
  mapWithConcurrency,
  projectStatusUpdateEvent,
  WS_EVENTS,
  type OwnedBotRuntimeEntry,
} from "@alook/shared"
import { queries, withD1Retry, type Database } from "@alook/shared/db"
import type { OwnerAuthEnvelope } from "@alook/shared/owner-auth"
import { createActorEgress } from "./actor-egress"
import { fanOutRemoteLocalClonesTeardown, pushBotEventToMachine } from "./bot-push"
import { broadcastToUsers, type ApiCommunityUserDelivery } from "./broadcast"
import { syncOwnerScheduleAlarm } from "./daemon-im-audit"
import { forceCloseCommunityMachinesByDoNames } from "./machine-disconnect"
import { offlineMachineOwnedBotRuntime, syncServerRoomPresence } from "./presence"
import {
  broadcastDeliveriesSafe,
  broadcastSplitBotProfileUpdate,
  broadcastToUserSafe,
  buildBotFollowUpdateEvent,
  fanOutStatusUpdate,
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
          await broadcastSplitBotProfileUpdate(deps, { ...bot, serverId }, {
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

export async function fanOutServerAddableMembersInvalidation(
  deps: ApiFanoutDeps,
  serverId: string,
  excludeUserId?: string,
): Promise<void> {
  try {
    const memberUserIds = await withD1Retry(
      () => queries.communityMember.listMemberUserIds(deps.db, serverId),
      { route: "bot-fanout:server-addable-members-invalidation" },
    )
    const recipients = excludeUserId
      ? memberUserIds.filter((uid) => uid !== excludeUserId)
      : memberUserIds
    if (recipients.length === 0) return
    await broadcastToUsers(deps, recipients, {
      type: WS_EVENTS.MEMBER_UPDATE,
      serverId,
      memberId: "",
      changes: {},
    })
  } catch (error) {
    log.warn("fanout_server_addable_members_invalidation_failed", {
      serverId,
      errorCategory: error instanceof Error ? error.name : "NonError",
    })
  }
}

const BOT_PRESENCE_ROOM_CONCURRENCY = 4

export async function fanOutBotsPresenceUpdate(
  deps: ApiFanoutDeps,
  botIds: readonly string[],
  online: boolean,
  ownerUserId?: string | null,
  options?: {
    readonly shouldBroadcast?: () => Promise<boolean>
    readonly filterBotIds?: (ids: readonly string[]) => Promise<readonly string[]>
  },
): Promise<boolean> {
  const uniqueBotIds = [...new Set(botIds.filter(Boolean))]
  if (uniqueBotIds.length === 0) return true
  try {
    const [peersByBot, serversByBot] = await Promise.all([
      withD1Retry(
        () => queries.communityFriendship.listDirectPresencePeersForUsers(deps.db, uniqueBotIds),
        { route: "bot-fanout:presence-direct-peers" },
      ),
      withD1Retry(
        () => queries.communityMember.listServerIdsForUsers(deps.db, uniqueBotIds),
        { route: "bot-fanout:presence-servers" },
      ),
    ])
    if (options?.shouldBroadcast && !(await options.shouldBroadcast())) return true
    const targetBotIds = options?.filterBotIds
      ? await options.filterBotIds(uniqueBotIds)
      : uniqueBotIds
    if (targetBotIds.length === 0) return true

    const directPeersFor = (id: string) => [
      ...new Set([
        ...(peersByBot.get(id)?.allPeerIds ?? []),
        ...(ownerUserId ? [ownerUserId] : []),
      ]),
    ]
    if (targetBotIds.length === 1) {
      const userId = targetBotIds[0]!
      const directPeers = directPeersFor(userId)
      const serverIds = serversByBot.get(userId) ?? []
      await Promise.all([
        directPeers.length > 0
          ? broadcastToUsers(deps, directPeers, { type: WS_EVENTS.PRESENCE_UPDATE, userId, online })
          : Promise.resolve(),
        serverIds.length > 0
          ? syncServerRoomPresence(deps.env, serverIds, [userId], online)
          : Promise.resolve(),
      ])
      return true
    }

    const deliveries: ApiCommunityUserDelivery[] = []
    const botsByServer = new Map<string, string[]>()
    for (const botId of targetBotIds) {
      for (const peerId of directPeersFor(botId)) {
        deliveries.push({
          userId: peerId,
          event: { type: WS_EVENTS.PRESENCE_UPDATE, userId: botId, online },
        })
      }
      for (const serverId of serversByBot.get(botId) ?? []) {
        const list = botsByServer.get(serverId)
        if (list) list.push(botId)
        else botsByServer.set(serverId, [botId])
      }
    }
    await Promise.all([
      deliveries.length > 0 ? broadcastDeliveriesSafe(deps, deliveries) : Promise.resolve(),
      botsByServer.size > 0
        ? mapWithConcurrency(
            [...botsByServer.entries()],
            BOT_PRESENCE_ROOM_CONCURRENCY,
            ([serverId, serverBotIds]) =>
              syncServerRoomPresence(deps.env, [serverId], serverBotIds, online),
          )
        : Promise.resolve(),
    ])
    return true
  } catch (err) {
    log.warn("fanout_bot_presence_update_failed", {
      botCount: uniqueBotIds.length,
      online,
      err: String(err),
    })
    return false
  }
}

export async function fanOutBotPresenceUpdate(
  deps: ApiFanoutDeps,
  userId: string,
  online: boolean,
  ownerUserId?: string | null,
): Promise<void> {
  await fanOutBotsPresenceUpdate(deps, [userId], online, ownerUserId)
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
  priorFriendPeers?: string[]
  priorFriendships?: queries.communityFriendship.BotSoftDeleteFriendshipRow[]
  pendingCardCancelBroadcasts?: queries.communityFriendship.FriendshipBroadcast[]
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
    priorFriendships,
    priorScheduleEventIds,
  ] = await Promise.all([
    queries.communityBot.listBotServerMemberships(db, botId, ownerId),
    queries.communityBot.listBotChannelFollowTargets(db, botId, ownerId),
    queries.communityGroupDm.listGroupDmChannelIdsForUser(db, botId),
    queries.communityFriendship.listDirectPresencePeersForUsers(db, [botId]),
    queries.communityFriendship.listActiveFriendshipsForBot(db, botId),
    queries.communityBot.listBotScheduleEventIds(db, botId, ownerId),
  ])
  const pendingCardCancelBroadcasts =
    await queries.communityFriendship.buildCancelledCardBroadcastsForFriendships(
      db,
      priorFriendships,
    )
  const peerSnap = directPeersByUser.get(botId)
  const directPeerIds = peerSnap?.allPeerIds ?? []
  const priorDirectPeers = [...new Set([...directPeerIds, ownerId])].filter(
    (uid) => uid !== botId,
  )
  const priorFriendPeers = [...new Set(peerSnap?.friendIds ?? [])].filter(
    (uid) => uid !== botId,
  )
  return {
    priorMemberships,
    priorFollows,
    priorGroupDmChannelIds,
    priorDirectPeers,
    priorFriendPeers,
    priorFriendships,
    pendingCardCancelBroadcasts,
    priorScheduleEventIds,
  }
}

export function buildBotSoftDeleteFanoutTasks(
  deps: ApiFanoutDeps,
  input: {
    botId: string
    ownerId: string
    snapshot: BotSoftDeleteSnapshot
    teardownRemoteLocalClones?: { hostMachineId: string | null; ownerAuth?: OwnerAuthEnvelope }
    skipOwnerDeliveries?: boolean
  },
): Array<() => Promise<unknown>> {
  const { botId, ownerId, snapshot, teardownRemoteLocalClones, skipOwnerDeliveries } = input
  const followUpdatedAt = new Date().toISOString()
  const ownerDeliveries = skipOwnerDeliveries
    ? []
    : [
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
  const friendshipDeliveries: ApiCommunityUserDelivery[] = []
  const seenFriendRemove = new Set<string>()
  const pushFriendRemove = (targetUserId: string, friendshipId: string) => {
    if (!targetUserId || targetUserId === botId) return
    if (skipOwnerDeliveries && targetUserId === ownerId) return
    const key = `${targetUserId}:${friendshipId}`
    if (seenFriendRemove.has(key)) return
    seenFriendRemove.add(key)
    friendshipDeliveries.push({
      userId: targetUserId,
      event: { type: WS_EVENTS.FRIEND_REMOVE, friendshipId },
    })
  }
  for (const friendship of snapshot.priorFriendships ?? []) {
    pushFriendRemove(friendship.peerUserId, friendship.id)
    if (
      friendship.peerIsBot
      && friendship.peerOwnerUserId
      && friendship.peerOwnerUserId !== friendship.peerUserId
    ) {
      pushFriendRemove(friendship.peerOwnerUserId, friendship.id)
    }
    if (friendship.status === "pending" && friendship.requesterId === botId) {
      pushFriendRemove(ownerId, friendship.id)
    }
  }
  for (const broadcast of snapshot.pendingCardCancelBroadcasts ?? []) {
    if (broadcast.userId === botId) continue
    if (skipOwnerDeliveries && broadcast.userId === ownerId) continue
    friendshipDeliveries.push(broadcast)
  }
  const statusRecipients = [
    ...new Set([
      ...(snapshot.priorFriendPeers ?? []),
      ...(skipOwnerDeliveries ? [] : [ownerId]),
    ]),
  ].filter((uid) => uid !== botId && (!skipOwnerDeliveries || uid !== ownerId))
  const tasks: Array<() => Promise<unknown>> = [
    ...(ownerDeliveries.length > 0 ? [() => broadcastDeliveriesSafe(deps, ownerDeliveries)] : []),
    ...(friendshipDeliveries.length > 0
      ? [() => broadcastDeliveriesSafe(deps, friendshipDeliveries)]
      : []),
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
    ...(snapshot.priorMemberships.length > 0
      ? [() => syncServerRoomPresence(deps.env, snapshot.priorMemberships, [botId], false)]
      : []),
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
  if (teardownRemoteLocalClones) {
    tasks.unshift(() =>
      fanOutRemoteLocalClonesTeardown(
        deps.env,
        deps.db,
        ownerId,
        botId,
        teardownRemoteLocalClones.hostMachineId,
        {
          includeHostMachine: false,
          ...(teardownRemoteLocalClones.ownerAuth ? { ownerAuth: teardownRemoteLocalClones.ownerAuth } : {}),
        },
      ),
    )
  }
  if (snapshot.priorDirectPeers.length > 0) {
    tasks.push(() =>
      fanOutToUsers(deps, snapshot.priorDirectPeers, {
        type: WS_EVENTS.PRESENCE_UPDATE,
        userId: botId,
        online: false,
      }),
    )
  }
  if (statusRecipients.length > 0) {
    tasks.push(() =>
      fanOutToUsers(
        deps,
        statusRecipients,
        projectStatusUpdateEvent({
          userId: botId,
          statusEmoji: null,
          statusText: null,
          revealBot: true,
        }),
      ),
    )
  }
  return tasks
}

export type BotLifecycleFanoutTarget = {
  id: string
  name: string
  discriminator: string
  description?: string | null
  machineId?: string | null
  image?: string | null
  avatarVersion?: number
  ownerUserId?: string | null
  seedMemoryMd?: string
  ownerAuth?: OwnerAuthEnvelope
}

export async function fanOutBotActivationFollowUpdates(
  deps: ApiFanoutDeps,
  input: { bot: BotLifecycleFanoutTarget & { ownerUserId: string }; active: boolean },
): Promise<void> {
  const { bot, active } = input
  try {
    const followTargets = await queries.communityBot.listBotChannelFollowTargets(deps.db, bot.id, bot.ownerUserId)
    if (followTargets.length === 0) return
    const updatedAt = new Date().toISOString()
    const followBot = active ? { ...bot, image: bot.image ?? null, avatarVersion: bot.avatarVersion ?? 0 } : undefined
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
          bot: followBot,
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

async function clearPresetsSafe(
  run: () => Promise<Array<{ botUserId: string; statusEmoji: null; statusText: null }>>,
  route: string,
  event: string,
  meta: Record<string, string>,
) {
  return withD1Retry(run, { route }).catch((err) => {
    log.warn(event, { ...meta, route, err: String(err) })
    return []
  })
}

export async function fanOutBotActivation(
  deps: ApiFanoutDeps,
  input: {
    ownerId: string
    owner?: { name: string; discriminator: string } | null
    bots: readonly BotLifecycleFanoutTarget[]
    emitFollowUpdates?: boolean
    freshlyCreated?: boolean
  },
): Promise<ReadonlySet<string> | null> {
  const { ownerId, bots, emitFollowUpdates, freshlyCreated } = input
  if (bots.length === 0) return new Set()
  const owner = input.owner !== undefined
    ? input.owner
    : await queries.user.getUserPublic(deps.db, ownerId).catch((err) => {
        log.warn("bot_activation_owner_lookup_failed", { ownerId, err: String(err) })
        return null
      })
  if (owner) {
    await Promise.all(
      bots.map((bot) =>
        bot.machineId
          ? pushBotEventToMachine(deps.env, bot.machineId, {
              type: "bot:added",
              botId: bot.id,
              name: bot.name,
              discriminator: bot.discriminator,
              description: bot.description || undefined,
              ownerName: owner.name,
              ownerDiscriminator: owner.discriminator,
              ...(bot.seedMemoryMd !== undefined ? { seedMemoryMd: bot.seedMemoryMd } : {}),
              ...(bot.ownerAuth !== undefined ? { ownerAuth: bot.ownerAuth } : {}),
            }).catch((err) => {
              log.warn("bot_activation_push_failed", { botId: bot.id, err: String(err) })
            })
          : Promise.resolve(),
      ),
    )
  }
  const readOnlineBotIds = (ids: readonly string[]): Promise<ReadonlySet<string> | null> =>
    queries.communityMachine
      .getBotPresenceStates(deps.db, [...ids])
      .then((res) => res.onlineBotUserIds)
      .catch((err) => {
        log.warn("bot_activation_presence_lookup_failed", { ownerId, err: String(err) })
        return null
      })
  let latestOnlineBotIds = await readOnlineBotIds(bots.map((b) => b.id))
  if (freshlyCreated && !emitFollowUpdates) {
    if (!latestOnlineBotIds) return null
    const onlineBots = bots.filter((bot) => latestOnlineBotIds!.has(bot.id))
    if (onlineBots.length === 0) return latestOnlineBotIds
    const runtimeEntries: OwnedBotRuntimeEntry[] = onlineBots
      .filter((bot): bot is BotLifecycleFanoutTarget & { machineId: string } => Boolean(bot.machineId))
      .map((bot) => ({
        botId: bot.id,
        machineId: bot.machineId,
        online: true,
        state: "idle",
        clones: [],
      }))
    const deliveries: ApiCommunityUserDelivery[] = [
      ...onlineBots.map((bot) => ({
        userId: ownerId,
        event: { type: WS_EVENTS.PRESENCE_UPDATE, userId: bot.id, online: true },
      })),
      ...(runtimeEntries.length > 0
        ? [{ userId: ownerId, event: { type: WS_EVENTS.BOT_RUNTIME_UPDATE, bots: runtimeEntries } }]
        : []),
    ]
    await broadcastDeliveriesSafe(deps, deliveries)
    return latestOnlineBotIds
  }
  const onlineIds = bots.filter((bot) => latestOnlineBotIds?.has(bot.id)).map((bot) => bot.id)
  const filterStillOnline = async (ids: readonly string[]): Promise<string[]> => {
    const live = await readOnlineBotIds(ids)
    latestOnlineBotIds = live
    return live ? ids.filter((id) => live.has(id)) : []
  }
  const [presenceOk] = await Promise.all([
    onlineIds.length > 0
      ? fanOutBotsPresenceUpdate(deps, onlineIds, true, ownerId, { filterBotIds: filterStillOnline })
      : Promise.resolve(true),
    ...(emitFollowUpdates
      ? bots.map((bot) => fanOutBotActivationFollowUpdates(deps, {
          bot: { ...bot, ownerUserId: bot.ownerUserId ?? ownerId },
          active: true,
        }))
      : []),
  ])
  const remainingOnlineIds = onlineIds.filter((id) => latestOnlineBotIds?.has(id))
  if (remainingOnlineIds.length > 0) {
    latestOnlineBotIds = presenceOk ? await readOnlineBotIds(remainingOnlineIds) : null
  }
  const runtimeEntries: OwnedBotRuntimeEntry[] = []
  for (const bot of bots) {
    if (!bot.machineId || !latestOnlineBotIds?.has(bot.id)) continue
    runtimeEntries.push({
      botId: bot.id,
      machineId: bot.machineId,
      online: true,
      state: "idle",
      clones: [],
    })
  }
  if (runtimeEntries.length > 0) {
    await broadcastToUserSafe(deps, ownerId, { type: WS_EVENTS.BOT_RUNTIME_UPDATE, bots: runtimeEntries })
  }
  return latestOnlineBotIds
}

export async function fanOutBotDeactivation(
  deps: ApiFanoutDeps,
  input: { ownerId: string; bot: string | BotLifecycleFanoutTarget; route: string; ownerAuth?: OwnerAuthEnvelope },
): Promise<void> {
  const { ownerId, route } = input
  const botId = typeof input.bot === "string" ? input.bot : input.bot.id
  try {
    const bot = typeof input.bot === "string"
      ? await queries.communityBot.getBotOwnedBy(deps.db, botId, ownerId)
      : input.bot
    if (!bot || ("isActive" in bot && bot.isActive)) return
    const hostMachineId = bot.machineId ?? null
    if (hostMachineId) {
      await pushBotEventToMachine(deps.env, hostMachineId, { type: "bot:removed", botId })
    }
    const cleared = await clearPresetsSafe(
      () => queries.communityMachine.clearBotActivityPresetOnDeactivate(deps.db, botId),
      `${route}:deactivate-preset-clear`,
      "bot_deactivate_preset_clear_failed",
      { botId },
    )
    await fanOutRemoteLocalClonesTeardown(
      deps.env,
      deps.db,
      ownerId,
      botId,
      hostMachineId,
      {
        includeHostMachine: false,
        ...(input.ownerAuth ? { ownerAuth: input.ownerAuth } : {}),
      },
    )
    const isStillInactive = async () => {
      const current = await queries.communityBot.getBotOwnedBy(deps.db, botId, ownerId)
      return Boolean(current && !current.isActive)
    }
    if (!(await isStillInactive())) return
    const botOwnerId = bot.ownerUserId ?? ownerId
    await Promise.all([
      cleared.length > 0 ? fanOutStatusUpdate(deps, botId, null, null, botOwnerId) : undefined,
      fanOutBotsPresenceUpdate(deps, [botId], false, botOwnerId, { shouldBroadcast: isStillInactive }),
      broadcastToUserSafe(deps, botOwnerId, { type: WS_EVENTS.BOT_RUNTIME_UPDATE, bots: [], removedBotIds: [botId] }),
      fanOutBotActivationFollowUpdates(deps, { bot: { ...bot, ownerUserId: botOwnerId }, active: false }),
    ])
  } catch (err) {
    log.warn("bot_deactivation_fanout_failed", { botId, route, err: String(err) })
  }
}

type MachineDisconnectOpts = { route: string; requireNullLastSeen?: boolean; activeBotsOnly?: boolean }

async function fanOutSingleMachineDisconnect(
  deps: ApiFanoutDeps,
  input: MachineDisconnectOpts & { machineId: string; userId: string },
): Promise<void> {
  const { machineId, userId, route, requireNullLastSeen, activeBotsOnly } = input
  const matchesOffline = (cur: { status: string; lastSeenAt: string | null } | null) =>
    Boolean(cur && cur.status === "offline" && (!requireNullLastSeen || cur.lastSeenAt === null))
  try {
    const machine = await queries.communityMachine.getMachineByIdForUser(deps.db, userId, machineId)
    if (!matchesOffline(machine)) return
    const [clearedBots, bots] = await Promise.all([
      clearPresetsSafe(
        () => queries.communityMachine.clearBotActivityPresetsOnDisconnect(deps.db, machineId),
        `${route}:disconnect-preset-clear`,
        "machine_disconnect_preset_clear_failed",
        { machineId },
      ),
      activeBotsOnly
        ? queries.communityBot.listBotsForMachine(deps.db, machineId)
        : queries.communityBot.listBotsBoundToMachine(deps.db, machineId, userId),
    ])
    const isStillOffline = async () =>
      matchesOffline(await queries.communityMachine.getMachineByIdForUser(deps.db, userId, machineId))
    if (!(await isStillOffline())) return
    await Promise.all([
      offlineMachineOwnedBotRuntime(deps.env, userId, machineId),
      broadcastToUserSafe(deps, userId, {
        type: WS_EVENTS.MACHINE_STATUS,
        machineId,
        status: "offline",
        lastSeenAt: machine!.lastSeenAt ?? new Date().toISOString(),
      }),
      clearedBots.length > 0
        ? mapWithConcurrency(clearedBots, BOT_PRESENCE_ROOM_CONCURRENCY, ({ botUserId }) =>
            fanOutStatusUpdate(deps, botUserId, null, null, userId))
        : undefined,
      fanOutBotsPresenceUpdate(deps, bots.map((b) => b.id), false, userId, { shouldBroadcast: isStillOffline }),
    ])
  } catch (err) {
    log.warn("machine_disconnect_fanout_failed", { machineId, route, err: String(err) })
  }
}

export async function fanOutMachineDisconnect(
  deps: ApiFanoutDeps,
  input: MachineDisconnectOpts & {
    machines: ReadonlyArray<{
      machineId: string
      userId: string
      doName?: string | null
      doNames?: readonly string[]
    }>
  },
): Promise<void> {
  const { machines, ...opts } = input
  const uniqueDoNames = [
    ...new Set(machines.flatMap((m) => [...(m.doName ? [m.doName] : []), ...(m.doNames ?? [])])),
  ]
  await forceCloseCommunityMachinesByDoNames(deps.env, uniqueDoNames)
  const unique = [...new Map(machines.map((m) => [m.machineId, m])).values()]
  await mapWithConcurrency(unique, BOT_PRESENCE_ROOM_CONCURRENCY, ({ machineId, userId }) =>
    fanOutSingleMachineDisconnect(deps, { ...opts, machineId, userId }))
}
