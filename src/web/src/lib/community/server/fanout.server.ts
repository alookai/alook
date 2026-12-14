/**
 * These helpers must absorb failures and never reject: routes call them
 * fire-and-forget without a rejection handler.
 */

import { getCloudflareContext } from "@opennextjs/cloudflare"
import { queries, withD1Retry } from "@alook/shared/db"
import { createLogger, WS_EVENTS } from "@alook/shared"
import type { CommunityWsEvent } from "@alook/shared"
import type { Database } from "@alook/shared/db"
import { getDb } from "../../db"
import { broadcastCommunityDeliveries, broadcastToUser, broadcastToUsers, type CommunityUserDelivery } from "../../broadcast"

const log = createLogger({ service: "community-fanout" })

type BroadcastableEvent = CommunityWsEvent & { type: string }

async function getServerMemberUserIds(db: Database, serverId: string): Promise<string[]> {
  return queries.communityMember.listMemberUserIds(db, serverId)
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

export function fanOutToChannel(
  channelId: string,
  event: BroadcastableEvent,
  opts?: { recipients?: string[] }
): Promise<void> {
  try {
    const { env, ctx } = getCloudflareContext()
    const db = getDb((env as Env).DB)
    const work = (async () => {
      try {

        const userIds = opts?.recipients ?? await getChannelRecipientUserIds(db, channelId)
        await broadcastToRecipients(userIds, event)
      } catch (err) {
        log.warn("fanout_to_channel_failed", {
          eventType: event.type,
          targetId: channelId,
          err: String(err),
        })
      }
    })()
    // Callers deliberately fire-and-forget this helper. Keep the whole setup
    // alive from the first tick, including recipient resolution before the
    // leaf wake/broadcast operations register their own waitUntil promises.
    try { ctx.waitUntil(work) } catch { /* non-CF test/runtime context */ }
    return work
  } catch (err) {
    log.warn("fanout_to_channel_failed", {
      eventType: event.type,
      targetId: channelId,
      err: String(err),
    })
    return Promise.resolve()
  }
}

/**
 * Fan out an event to both access members of a DM channel (type=dm). DMs are
 * channels now — kept as a thin named wrapper for the DM call sites; the
 * recipient set is the channel's relation='access' members.
 */
export function fanOutToDM(
  channelId: string,
  event: BroadcastableEvent,
): Promise<void> {
  try {
    const { env, ctx } = getCloudflareContext()
    const db = getDb((env as Env).DB)
    const work = (async () => {
      try {
        const dm = await queries.communityDm.getDM(db, channelId)
        if (!dm) {
          log.warn("fanOutToDM: DM channel not found", { channelId })
          return
        }
        const userIds = await queries.communityChannel.listChannelMemberUserIds(db, channelId)
        await broadcastToRecipients(userIds, event)
      } catch (err) {
        log.warn("fanout_to_dm_failed", {
          eventType: event.type,
          targetId: channelId,
          err: String(err),
        })
      }
    })()
    try { ctx.waitUntil(work) } catch { /* non-CF test/runtime context */ }
    return work
  } catch (err) {
    log.warn("fanout_to_dm_failed", {
      eventType: event.type,
      targetId: channelId,
      err: String(err),
    })
    return Promise.resolve()
  }
}

async function getProfileAudience(
  db: Database,
  userId: string,
  ownerUserId?: string | null,
): Promise<string[]> {
  const [coMembers, friends, dmPeers, groupDmPeers] = await Promise.all([
    queries.communityMember.getCoMemberUserIds(db, userId),
    queries.communityFriendship.getFriendUserIds(db, userId),
    queries.communityDm.listDmPeerUserIds(db, userId),
    queries.communityDm.listGroupDmPeerUserIds(db, userId),
  ])
  return [...new Set([
    userId,
    ...coMembers,
    ...friends,
    ...dmPeers,
    ...groupDmPeers,
    ...(ownerUserId ? [ownerUserId] : []),
  ])]
}

export function fanOutIdentityUpdate(
  userId: string,
  avatar: string | null,
  avatarVersion: number,
  ownerUserId?: string | null,
): Promise<void> {
  try {
    const { env, ctx } = getCloudflareContext()
    const db = getDb((env as Env).DB)
    const work = (async () => {
      try {
        const audience = await getProfileAudience(db, userId, ownerUserId)
        await broadcastToRecipients(audience, {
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
    try { ctx.waitUntil(work) } catch { }
    return work
  } catch (error) {
    log.warn("fanout_identity_update_failed", {
      subjectId: userId,
      errorCategory: error instanceof Error ? error.name : "NonError",
    })
    return Promise.resolve()
  }
}

/**
 * Fan out a status change to every visible surface, including the author's
 * other tabs and devices.
 */
export async function fanOutStatusUpdate(
  userId: string,
  statusEmoji: string | null,
  statusText: string | null,
  ownerUserId?: string | null,
): Promise<void> {
  try {
    const { env } = getCloudflareContext()
    const db = getDb((env as Env).DB)
    const audience = await getProfileAudience(db, userId, ownerUserId)
    await broadcastToRecipients(audience, {
      type: WS_EVENTS.STATUS_UPDATE,
      userId,
      statusEmoji,
      statusText,
    })
  } catch (err) {
    log.warn("fanout_status_update_failed", { userId, err: String(err) })
  }
}

export async function fanOutPresenceUpdate(
  userId: string,
  online: boolean,
  ownerUserId?: string | null,
): Promise<void> {
  try {
    const { env } = getCloudflareContext()
    const db = getDb((env as Env).DB)
    const audience = await getProfileAudience(db, userId, ownerUserId)
    await broadcastToRecipients(audience, {
      type: WS_EVENTS.PRESENCE_UPDATE,
      userId,
      online,
    })
  } catch (err) {
    log.warn("fanout_presence_update_failed", { userId, online, err: String(err) })
  }
}

export async function fanOutProfileUpdate(profile: {
  id: string
  name: string
  discriminator: string
  aboutMe: string
  bannerColor: string | null
  identity: { kind: "human" } | {
    kind: "bot"
    ownerProfile: { id: string }
  }
}): Promise<void> {
  try {
    const { env } = getCloudflareContext()
    const db = getDb((env as Env).DB)
    const kind = profile.identity.kind
    const ownerUserId = kind === "bot" ? profile.identity.ownerProfile.id : null
    const audience = await getProfileAudience(db, profile.id, ownerUserId)
    await broadcastToRecipients(audience, {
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

export function fanOutToServerMembers(
  serverId: string,
  event: BroadcastableEvent,
): Promise<void> {
  try {
    const { env, ctx } = getCloudflareContext()
    const db = getDb((env as Env).DB)
    // Register the whole recipient-resolution + broadcast chain immediately.
    // Most mutation routes intentionally fire-and-forget this helper; without
    // an outer waitUntil the worker may finish after the D1 await but before
    // broadcastToUsers gets a chance to register its own lifetime promise.
    const work = (async () => {
      try {
        const userIds = await getServerMemberUserIds(db, serverId)
        await broadcastToRecipients(userIds, event)
      } catch (err) {
        log.warn("fanout_to_server_members_failed", {
          eventType: event.type,
          targetId: serverId,
          err: String(err),
        })
      }
    })()
    try { ctx.waitUntil(work) } catch { /* non-CF test/runtime context */ }
    return work
  } catch (err) {
    log.warn("fanout_to_server_members_failed", {
      eventType: event.type,
      targetId: serverId,
      err: String(err),
    })
    return Promise.resolve()
  }
}

function registerWaitUntil(work: Promise<void>): Promise<void> {
  try {
    const { ctx } = getCloudflareContext()
    ctx.waitUntil(work)
  } catch {
    // Non-CF test/runtime context — caller may still await `work` directly.
  }
  return work
}

export function fanOutToUsers(
  userIds: string[],
  event: BroadcastableEvent,
): Promise<void> {
  return broadcastToRecipients(userIds, event)
}

/**
 * Safe wrapper around `broadcastToUser` for community routes: never rejects,
 * logs on failure, and registers with `ctx.waitUntil` so callers can fire and
 * forget without blocking HTTP TTFB.
 */
export function broadcastToUserSafe(
  userId: string,
  event: BroadcastableEvent,
): Promise<void> {
  const work = (async () => {
    try {
      await broadcastToUser(userId, event)
    } catch (err) {
      log.warn("broadcast_to_user_failed", {
        eventType: event.type,
        targetId: userId,
        err: String(err),
      })
    }
  })()
  return registerWaitUntil(work)
}

function broadcastToRecipients(
  userIds: string[],
  event: BroadcastableEvent,
): Promise<void> {
  if (userIds.length === 0) return Promise.resolve()
  const work = (async () => {
    try {
      await broadcastToUsers(userIds, event)
    } catch (err) {
      log.warn("broadcast_to_recipients_failed", {
        recipientCount: userIds.length,
        type: event.type,
        err: String(err),
      })
    }
  })()
  return registerWaitUntil(work)
}

export function broadcastDeliveriesSafe(
  deliveries: readonly CommunityUserDelivery[],
): Promise<void> {
  if (deliveries.length === 0) return Promise.resolve()
  const work = (async () => {
    try {
      await broadcastCommunityDeliveries(deliveries)
    } catch (err) {
      log.warn("broadcast_deliveries_failed", {
        deliveryCount: deliveries.length,
        err: String(err),
      })
    }
  })()
  return registerWaitUntil(work)
}

export function publishServerMemberLeaves(serverId: string, userIds: readonly string[]): Promise<void> {
  const leaving = [...new Set(userIds)]
  if (leaving.length === 0) return Promise.resolve()
  const work = (async () => {
    const selfDeliveries: CommunityUserDelivery[] = leaving.map((userId) => ({
      userId,
      event: { type: WS_EVENTS.MEMBER_LEAVE, serverId, userId },
    }))
    let remainingMembers: string[] = []
    try {
      const { env } = getCloudflareContext()
      remainingMembers = await getServerMemberUserIds(getDb((env as Env).DB), serverId)
    } catch (err) {
      log.warn("publish_server_member_leaves_roster_failed", { serverId, err: String(err) })
    }
    await Promise.all([
      broadcastDeliveriesSafe(selfDeliveries),
      ...(remainingMembers.length > 0
        ? leaving.map((userId) => fanOutToUsers(remainingMembers, { type: WS_EVENTS.MEMBER_LEAVE, serverId, userId }))
        : []),
    ])
  })()
  return registerWaitUntil(work)
}
