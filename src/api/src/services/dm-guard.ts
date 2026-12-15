import { queries, type Database } from "@alook/shared/db"

export type ApiGuardDmOpenResult =
  | { ok: true }
  | { ok: false; status: 400 | 403 | 404; error: string; code?: string }

export async function guardDmOpen(
  db: Database,
  senderId: string,
  peerId: string,
  opts?: { callerKind?: "human" | "bot" },
): Promise<ApiGuardDmOpenResult> {
  const callerKind = opts?.callerKind ?? "human"

  if (senderId === peerId) {
    return { ok: false, status: 400, error: "cannot DM yourself", code: "cannot_dm_self" }
  }

  const batch = await queries.communityFriendship.checkFriendshipRelationsBatch(
    db,
    senderId,
    [peerId],
  )
  const peer = batch.usersById.get(peerId)
  if (!peer || peer.deletedAt !== null) {
    return { ok: false, status: 404, error: "user not found", code: "user_not_found" }
  }
  if (batch.blockedTargetIds.has(peerId)) {
    return { ok: false, status: 403, error: "blocked", code: "blocked" }
  }
  if (!batch.acceptedTargetIds.has(peerId)) {
    if (peer.isBot === true && callerKind === "human") {
      return { ok: false, status: 404, error: "user not found", code: "user_not_found" }
    }
    return { ok: false, status: 403, error: "not friends", code: "not_friends" }
  }
  return { ok: true }
}
