import { createLogger, WS_EVENTS } from "@alook/shared"
import { queries, withD1Retry, type Database } from "@alook/shared/db"
import { broadcastToUsers, type ApiBroadcastDeps } from "./broadcast"
import type { ApiFanoutDeps } from "./fanout"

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
  },
): Promise<void> {
  try {
    const audience = await getProfileAudience(deps.db, profile.id, profile.ownerUserId)
    if (audience.length === 0) return
    await broadcastToUsers(deps, audience, {
      type: WS_EVENTS.PROFILE_UPDATE,
      userId: profile.id,
      name: profile.name,
      discriminator: profile.discriminator,
      aboutMe: profile.aboutMe,
      bannerColor: profile.bannerColor,
      kind: "bot",
      ownerUserId: profile.ownerUserId,
    })
  } catch (err) {
    log.warn("fanout_bot_profile_update_failed", { userId: profile.id, err: String(err) })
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
