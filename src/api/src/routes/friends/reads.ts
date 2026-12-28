import { BUSINESS_SCHEMA_VERSION, CommunityAcceptedFriendsReadSchema, CommunityBlockedFriendsReadSchema, CommunityPendingFriendsReadSchema, PRESENCE_MEMBER_CAP, type CommunityAcceptedFriendsRead, type CommunityBlockedFriendsRead, type CommunityPendingFriendsRead } from "@alook/shared"
import { queries, readOrStale, withD1Retry } from "@alook/shared/db"
import { Hono } from "hono"
import { isAgentActor, requireCommunityActor, requireHumanAuth } from "../../middleware/auth"
import { getActorEgress } from "../../services/actor-egress"
import { readCommunityResourceBundle } from "../../services/attention-resources"
import { getDb } from "../../services/db"
import { requireServerMember } from "../../services/permissions"
import {
  fetchUserPresence,
  resolveFriendPresence,
  toFriendCard,
} from "../../services/presence"
import type { AppEnv } from "../../types"
import { rejectBotResponse } from "../route-helpers"

export const friendsReadRoutes = new Hono<AppEnv>()
  .get("/accepted", requireCommunityActor(), async (c) => {
    const db = getDb(c.env.DB)
    const actor = c.get("actor")!
    const userId = actor.userId

    if (isAgentActor(actor)) {
      const buckets = await withD1Retry(
        () => queries.communityFriendship.listAgentFriends(db, userId),
        { route: "community/friends/accepted:bot" },
      )
      const onlineSet = await resolveFriendPresence(
        c.env,
        buckets.accepted.map((r) => r.peerUserId),
        userId,
      )
      return c.json({ accepted: buckets.accepted.map((r) => toFriendCard(r, onlineSet)) }, 200)
    }

    const excludeServerId = c.req.query("excludeServerId")?.trim() || null
    if (excludeServerId) {
      const auth = await requireServerMember(db, excludeServerId, userId)
      if (!auth.ok) return c.json({ error: auth.error }, auth.status)
    }

    const { value } = await readOrStale<CommunityAcceptedFriendsRead>(
      async () => {
        const rows = await queries.communityFriendship.listFriends(db, userId)
        const totalFriends = rows.length
        let filtered = rows
        if (excludeServerId && rows.length > 0) {
          const existing = await queries.communityMember.getMembersByUserIds(
            db,
            excludeServerId,
            rows.map((row) => row.friendUserId),
          )
          const existingUserIds = new Set(existing.map((member) => member.userId))
          filtered = rows.filter((row) => !existingUserIds.has(row.friendUserId))
        }
        const friends = filtered.map((row) => ({ id: row.id, userId: row.friendUserId, sub: "" }))
        const resources = await readCommunityResourceBundle(db, userId, {
          channelIds: [],
          profileIds: friends.map((row) => row.userId),
        })
        return CommunityAcceptedFriendsReadSchema.parse({
          contractVersion: BUSINESS_SCHEMA_VERSION,
          friends,
          resources,
          ...(excludeServerId ? { totalFriends } : {}),
        })
      },
      CommunityAcceptedFriendsReadSchema.parse({
        contractVersion: BUSINESS_SCHEMA_VERSION,
        friends: [],
        stale: true,
      }),
      { route: "community/friends/accepted" },
    )
    return c.json(value, 200)
  })
  .get("/blocked", requireCommunityActor(), async (c) => {
    const actor = c.get("actor")!
    const denied = rejectBotResponse(actor)
    if (denied) return denied

    const db = getDb(c.env.DB)
    const { value } = await readOrStale<CommunityBlockedFriendsRead>(
      async () => {
        const rows = await queries.communityFriendship.listBlocked(db, actor.userId)
        const blocked = rows.map((row) => ({ id: row.id, userId: row.blockedUserId }))
        const resources = await readCommunityResourceBundle(db, actor.userId, {
          channelIds: [],
          profileIds: blocked.map((row) => row.userId),
          alwaysHideNonFriendBots: true,
        })
        return CommunityBlockedFriendsReadSchema.parse({
          contractVersion: BUSINESS_SCHEMA_VERSION,
          blocked,
          resources,
        })
      },
      CommunityBlockedFriendsReadSchema.parse({
        contractVersion: BUSINESS_SCHEMA_VERSION,
        blocked: [],
        stale: true,
      }),
      { route: "community/friends/blocked" },
    )
    return c.json(value, 200)
  })
  .get("/pending", requireCommunityActor(), async (c) => {
    const db = getDb(c.env.DB)
    const actor = c.get("actor")!
    const userId = actor.userId

    if (isAgentActor(actor)) {
      const buckets = await withD1Retry(
        () => queries.communityFriendship.listAgentFriends(db, userId),
        { route: "community/friends/pending:bot" },
      )
      const pendingRows = [...buckets.pendingIncoming, ...buckets.pendingOutgoing]
      const projectedCards = await getActorEgress(c, db, userId).projectPendingFriendCards(
        pendingRows,
        resolveFriendPresence(
          c.env,
          pendingRows.map((r) => r.peerUserId),
          userId,
        ),
      )
      return c.json(
        {
          pendingIncoming: projectedCards.slice(0, buckets.pendingIncoming.length),
          pendingOutgoing: projectedCards.slice(buckets.pendingIncoming.length),
        },
        200,
      )
    }

    const { value } = await readOrStale<CommunityPendingFriendsRead>(
      async () => {
        const rows = await queries.communityFriendship.listPending(db, userId)
        const pending = rows.map((row) => ({
          id: row.id,
          userId: row.userId,
          kind: row.kind,
          needsOwnerApproval: row.kind === "outgoing" ? null : row.needsOwnerApproval,
        }))
        const resources = await readCommunityResourceBundle(db, userId, {
          channelIds: [],
          profileIds: pending.map((row) => row.userId),
          alwaysHideNonFriendBots: true,
        })
        return CommunityPendingFriendsReadSchema.parse({
          contractVersion: BUSINESS_SCHEMA_VERSION,
          pending,
          resources,
        })
      },
      CommunityPendingFriendsReadSchema.parse({
        contractVersion: BUSINESS_SCHEMA_VERSION,
        pending: [],
        stale: true,
      }),
      { route: "community/friends/pending" },
    )
    return c.json(value, 200)
  })
  .get("/presence", requireHumanAuth(), async (c) => {
    const authUser = c.get("humanAuth")!
    const db = getDb(c.env.DB)
    const { value, stale } = await readOrStale<{ peerIds: string[] }>(
      async () => {
        const [allFriendIds, dmPeerIds, groupDmPeerIds] = await Promise.all([
          queries.communityFriendship.getFriendUserIds(db, authUser.userId),
          queries.communityDm.listDmPeerUserIds(db, authUser.userId),
          queries.communityDm.listGroupDmPeerUserIds(db, authUser.userId, {
            excludeBlocked: true,
          }),
        ])
        const peerIds: string[] = []
        const seen = new Set<string>()
        for (const id of [...allFriendIds, ...dmPeerIds, ...groupDmPeerIds]) {
          if (!id || id === authUser.userId || seen.has(id)) continue
          seen.add(id)
          peerIds.push(id)
        }
        return { peerIds: peerIds.slice(0, PRESENCE_MEMBER_CAP) }
      },
      { peerIds: [] },
      { route: "community/friends/presence" },
    )

    const presence = stale
      ? undefined
      : await fetchUserPresence(c.env, value.peerIds, authUser.userId)
    return c.json(presence ?? { online: [], offline: [], stale: true }, 200)
  })
