import { withAuth } from "@/lib/middleware/auth-policy"
import { queries, readOrStale } from "@alook/shared/db"
import { PRESENCE_MEMBER_CAP } from "@alook/shared"
import { getDb } from "@/lib/db"
import { humanAuthPolicy } from "@/lib/middleware/auth"
import { writeJSON } from "@/lib/middleware/helpers"
import { fetchUserPresence } from "@/lib/community/social/member-presence"

/**
 * Bulk online-status check for the caller's own friends.
 *
 * Presence is WS-connection-based (see `ws-do`'s `WebSocketDurableObject`),
 * so it can't be answered from D1 — this fans out to the `ws-do` worker's
 * generic `/presence/users` endpoint the same way
 * `servers/[id]/presence/route.ts` does for server members. The friend id
 * list is looked up server-side from `ctx.userId` — callers can never pass
 * in arbitrary ids to probe someone else's presence.
 */
export const GET = withAuth(humanAuthPolicy, async (_req, ctx) => {
  const db = getDb(ctx.env.DB)
  // D1 read is fail-closed via `readOrStale`; a transient outage yields
  // `{ online: [] }` with `stale: true` rather than a 500.
  const { value, stale } = await readOrStale<{ peerIds: string[] }>(
    async () => {
      const [allFriendIds, dmPeerIds] = await Promise.all([
        queries.communityFriendship.getFriendUserIds(db, ctx.userId),
        queries.communityDm.listDmPeerUserIds(db, ctx.userId),
      ])
      const peerIds: string[] = []
      const seen = new Set<string>()
      for (const id of [...allFriendIds, ...dmPeerIds]) {
        if (!id || id === ctx.userId || seen.has(id)) continue
        seen.add(id)
        peerIds.push(id)
      }
      // There's no enforced cap on friend/DM peer count today — reuse the
      // server presence cap defensively so a pathological list can't blow past
      // `/presence/users`'s own 1000-id limit and fail the whole check.
      return { peerIds: peerIds.slice(0, PRESENCE_MEMBER_CAP) }
    },
    { peerIds: [] },
    { route: "community/friends/presence" },
  )

  const presence = stale ? undefined : await fetchUserPresence(ctx.env, value.peerIds, ctx.userId)
  return writeJSON(presence ?? { online: [], offline: [], stale: true })
})
