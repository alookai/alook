import { createLogger, WS_EVENTS } from "@alook/shared"
import { queries, withD1Retry, type Database } from "@alook/shared/db"
import { broadcastToUsers, type ApiBroadcastDeps } from "./broadcast"
import { broadcastSplitBotProfileUpdate, type ApiFanoutDeps } from "./fanout"

const log = createLogger({ service: "api-community-bot-fanout" })

function trackLifetime(deps: ApiBroadcastDeps, work: Promise<unknown>): void {
  if (!deps.executionCtx) return
  try {
    deps.executionCtx.waitUntil(work)
  } catch {
    // Non-CF test context
  }
}

async function getProfileAudience(
  db: Database,
  userId: string,
  ownerUserId?: string | null,
): Promise<string[]> {
  const [coMembers, friends, dmPeers, groupDmPeers] = await Promise.all([
    withD1Retry(() => queries.communityMember.getCoMemberUserIds(db, userId), {
      route: "bot-fanout:co-members",
    }),
    withD1Retry(() => queries.communityFriendship.getFriendUserIds(db, userId), {
      route: "bot-fanout:friends",
    }),
    withD1Retry(() => queries.communityDm.listDmPeerUserIds(db, userId), {
      route: "bot-fanout:dm-peers",
    }),
    withD1Retry(() => queries.communityDm.listGroupDmPeerUserIds(db, userId), {
      route: "bot-fanout:group-dm-peers",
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

export function fanOutBotIdentityUpdate(
  deps: ApiFanoutDeps,
  userId: string,
  avatar: string | null,
  avatarVersion: number,
  ownerUserId?: string | null,
): Promise<void> {
  const work = (async () => {
    try {
      const audience = await getProfileAudience(deps.db, userId, ownerUserId)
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
        // R2-P1-1: Only send `kind: "human"` / `ownerUserId: null` to server members who do NOT
        // have global bot visibility (owner, accepted friends, or co-members of another visible server)
        // so toggling `hideMyBots: true` in one server never clobbers Home/DM global bot caches.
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
        if (hiddenOnly.length === 0) return
        await broadcastSplitBotProfileUpdate(deps, bot, {
          visible: [],
          hiddenOnly,
        })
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
    const audience = await getProfileAudience(deps.db, userId, ownerUserId)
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
