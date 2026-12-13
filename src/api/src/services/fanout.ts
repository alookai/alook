import {
  createLogger,
  queries,
  withD1Retry,
  WS_EVENTS,
  type CommunityWsEvent,
  type Database,
} from "@alook/shared"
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

function trackLifetime(deps: ApiBroadcastDeps, work: Promise<unknown>): void {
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

export function fanOutToDM(
  deps: ApiFanoutDeps,
  channelId: string,
  event: BroadcastableEvent,
): Promise<void> {
  const work = (async () => {
    try {
      const userIds = await withD1Retry(
        () => queries.communityChannel.listChannelMemberUserIds(deps.db, channelId),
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
    const concurrency = Math.min(MEMBER_LEAVE_FANOUT_MAX_ACTIVE, tasks.length)
    let next = 0
    await Promise.all(
      Array.from({ length: concurrency }, async () => {
        while (next < tasks.length) {
          const index = next++
          await tasks[index]!()
        }
      }),
    )
  })()
  trackLifetime(deps, work)
  return work
}
