import { queries } from "@alook/shared/db"
import type { Database } from "@alook/shared/db"
import { resolveTargetForMember } from "@/lib/community/server/resolve-ref.server"
import { requireMessageSurfaceAccess } from "@/lib/community/server/permissions.server"

type ResolvedMessageChannel = {
  id: string
  type: string | null
  serverId: string | null
  parentChannelId: string | null
  parentMessageId: string | null
}

type ResolveMessageRefResult =
  | { ok: true; messageId: string; channelId: string; channel?: ResolvedMessageChannel }
  | { ok: false; status: number; error: string }

export async function resolveMessageRefForBot(
  db: Database,
  userId: string,
  raw: unknown,
  opts: { requireSurfaceAccess: boolean },
): Promise<ResolveMessageRefResult> {
  const body = (raw ?? {}) as { channel?: unknown; seq?: unknown }
  const ref = typeof body.channel === "string" ? body.channel : ""
  const seq = typeof body.seq === "number" ? body.seq : NaN
  if (!ref) return { ok: false, status: 400, error: "channel ref required" }
  if (!Number.isSafeInteger(seq) || seq <= 0) {
    return { ok: false, status: 400, error: "valid seq required" }
  }

  const resolved = await resolveTargetForMember(db, userId, ref, {
    createDmIfMissing: false,
    createThreadIfMissing: false,
    callerKind: "bot",
  })
  if ("error" in resolved) {
    return { ok: false, status: resolved.error, error: resolved.message }
  }

  const isRealDb = typeof (db as { select?: unknown })?.select === "function"
  if (opts.requireSurfaceAccess && isRealDb) {
    const [access, message] = await Promise.all([
      requireMessageSurfaceAccess(db, resolved.channelId, userId),
      queries.communityMessage.getMessageIdentityByChannelAndSeq(
        db,
        { channelId: resolved.channelId },
        seq,
      ),
    ])
    if (!access.ok) {
      return { ok: false, status: access.status, error: access.error }
    }
    if (!message) return { ok: false, status: 404, error: "message not found" }
    return {
      ok: true,
      messageId: message.id,
      channelId: message.channelId,
      channel: {
        id: access.value.channel.id,
        type: access.value.channel.type,
        serverId: access.value.channel.serverId,
        parentChannelId: access.value.channel.parentChannelId,
        parentMessageId: access.value.channel.parentMessageId,
      },
    }
  }

  let channel: ResolvedMessageChannel | undefined
  if (opts.requireSurfaceAccess) {
    const access = await requireMessageSurfaceAccess(
      db,
      resolved.channelId,
      userId,
    )
    if (!access.ok) {
      return { ok: false, status: access.status, error: access.error }
    }
    if (access.value?.channel) {
      channel = {
        id: access.value.channel.id,
        type: access.value.channel.type,
        serverId: access.value.channel.serverId,
        parentChannelId: access.value.channel.parentChannelId,
        parentMessageId: access.value.channel.parentMessageId,
      }
    }
  }

  const message = await queries.communityMessage.getMessageIdentityByChannelAndSeq(
    db,
    { channelId: resolved.channelId },
    seq,
  )
  if (!message) return { ok: false, status: 404, error: "message not found" }
  return {
    ok: true,
    messageId: message.id,
    channelId: message.channelId,
    ...(channel ? { channel } : {}),
  }
}
