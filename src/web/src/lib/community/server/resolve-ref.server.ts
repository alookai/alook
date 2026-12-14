import { NextResponse } from "next/server"
import { queries, withD1Retry } from "@alook/shared/db"
import { parseRef, DM_SERVER, GROUP_SERVER, GROUP_DM_ID_RE, isGroupDm, parseNameAndTag } from "@alook/shared"
import type { Database } from "@alook/shared/db"
import { guardDmOpen } from "./dm-guard.server"
import { createThreadForUser } from "./create-channels.server"

export type TargetResolution =
  | { kind: "channel"; channelId: string }
  | { kind: "dm"; channelId: string; otherUserId: string }
  | { error: 400 | 403 | 404; message: string; hint?: Array<{ id: string; path: string }> }

export interface ResolveTargetOpts {
  /** `send` only — auto-creates the DM row (guarded by `guardDmOpen`) if missing. */
  createDmIfMissing?: boolean
  /** `send` only — auto-creates the thread channel row if missing. */
  createThreadIfMissing?: boolean
  /** Threaded into `guardDmOpen` when `createDmIfMissing` — default "human". */
  callerKind?: "human" | "bot"
}

/**
 * Resolve a CLI path ref (`ChannelRef`, e.g. `/studio#0042/general`,
 * `/studio#0042/general/#42`, `/.dm/gusye#1231`) to a concrete channel/DM id,
 * scoped to `userId`'s memberships. Threads flatten to `{ kind: "channel",
 * channelId: <thread's own id> }` (debt #10 — threads ARE channels); the
 * caller (the `send` route) is responsible for reconstructing the full
 * `MessageTarget` (`kind: "thread"` with `parentChannelId`) before calling
 * `createCommunityMessage` — see plan §5's "MessageTarget reconstruction"
 * note, this function intentionally does NOT do that itself.
 *
 * Channel names are unique per server for top-level channels (migration
 * 0057's partial-unique index `idx_channel_server_name`) — the resolver
 * enforces the same invariant by matching only where `parentChannelId IS
 * NULL`. A thread is unreachable from this helper by name or id; use the
 * canonical `#seq` grammar to descend into one. Real-server refs require a
 * unique name#discriminator handle; bare names and internal ids are rejected.
 * `createDmIfMissing`/`createThreadIfMissing` are both `true` for `send`
 * only — every other route passes `false` so a stale ref never materializes
 * a DM/thread row as a side effect of a read.
 */
export async function resolveTargetForMember(
  db: Database,
  userId: string,
  ref: string,
  opts?: ResolveTargetOpts
): Promise<TargetResolution> {
  let parsed: ReturnType<typeof parseRef>
  try {
    parsed = parseRef(ref)
  } catch {
    return { error: 400, message: "malformed channel ref" }
  }

  // Message-pin form (`/server#disc/channel#N`) has no use in this API surface —
  // every endpoint that needs to pin a message takes a separate `seq` field
  // (`resolve`, `read`). Reject rather than silently ignoring the `#N`.
  if (parsed.seq !== undefined) {
    return { error: 400, message: "channel ref must not pin a specific message (#N) — use a separate seq field" }
  }

  if (parsed.server === DM_SERVER) {
    if (parsed.threadRootSeq !== undefined) {
      // DM messages have no channelId, so they can't be a thread's
      // parentChannelId (community_channel.parentChannelId always
      // references another community_channel) — not modeled today.
      return { error: 404, message: "DM threads are not supported" }
    }

    const handle = parseNameAndTag(parsed.channel)
    if (!handle) {
      return { error: 400, message: "invalid DM handle, expected name#0042" }
    }
    const peer = await queries.user.getUserByNameAndDiscriminator(db, handle.name, handle.discriminator)
    if (!peer) {
      return { error: 404, message: "user not found" }
    }
    const peerId = peer.id

    const existing = await queries.communityDm.getDMBetween(db, userId, peerId)
    if (existing) return { kind: "dm", channelId: existing.id, otherUserId: peerId }
    if (!opts?.createDmIfMissing) return { error: 404, message: "dm not found" }

    const guard = await guardDmOpen(db, userId, peerId, { callerKind: opts.callerKind })
    if (!guard.ok) return { error: guard.status, message: guard.error }
    const dm = await queries.communityDm.createOrGetDM(db, { userId1: userId, userId2: peerId })
    return { kind: "dm", channelId: dm.id, otherUserId: peerId }
  }

  if (parsed.server === GROUP_SERVER) {
    if (!GROUP_DM_ID_RE.test(parsed.channel)) {
      return { error: 400, message: "invalid group ref, expected /.group/<8-char-id>" }
    }
    const canSingleSql =
      typeof (db as unknown as { select?: unknown })?.select === "function"
      && typeof queries.communityRefResolve?.resolveGroupRefTargetForMember === "function"
    if (canSingleSql) {
      const resolved = await withD1Retry(
        () =>
          queries.communityRefResolve.resolveGroupRefTargetForMember(db, userId, {
            groupId: parsed.channel,
            threadRootSeq: parsed.threadRootSeq,
          }),
        { route: "community/resolve-ref:group-single" },
      )
      if (resolved.kind === "group_not_found") return { error: 404, message: "group not found" }
      if (resolved.kind === "channel") return { kind: "channel", channelId: resolved.channelId }
      if (resolved.kind === "root_message_not_found") {
        return { error: 404, message: `no message with seq #${parsed.threadRootSeq} in this channel` }
      }
      if (!opts?.createThreadIfMissing) {
        return { error: 404, message: "thread not found" }
      }
      const threadResult = await createThreadForUser(db, {
        messageId: resolved.rootMessageId,
        actorUserId: userId,
      })
      if (!threadResult.ok) {
        const status = threadResult.status === 400 || threadResult.status === 403
          ? threadResult.status
          : 404
        return { error: status, message: threadResult.error }
      }
      return { kind: "channel", channelId: threadResult.value.id }
    }

    const group = await withD1Retry(
      () => queries.communityChannel.getChannel(db, parsed.channel),
      { route: "community/resolve-ref:group-dm" },
    )
    if (!group || !isGroupDm(group.type)) return { error: 404, message: "group not found" }
    const isMember = await withD1Retry(
      () => queries.communityChannel.isChannelMember(db, group.id, userId, "access"),
      { route: "community/resolve-ref:group-member" },
    )
    if (!isMember) return { error: 404, message: "group not found" }

    if (parsed.threadRootSeq === undefined) {
      return { kind: "channel", channelId: group.id }
    }

    const rootMessage = await withD1Retry(
      () => queries.communityMessage.getMessageByChannelAndSeq(
        db,
        { channelId: group.id },
        parsed.threadRootSeq!,
      ),
      { route: "community/resolve-ref:group-root-message" },
    )
    if (!rootMessage || parsed.threadRootSeq === 0) {
      return { error: 404, message: `no message with seq #${parsed.threadRootSeq} in this channel` }
    }

    const existingThread = await withD1Retry(
      () => queries.communityChannel.getThreadChannelByParentMessage(db, group.id, rootMessage.id),
      { route: "community/resolve-ref:group-thread" },
    )
    if (existingThread) return { kind: "channel", channelId: existingThread.id }
    if (!opts?.createThreadIfMissing) {
      return { error: 404, message: "thread not found" }
    }

    const threadResult = await createThreadForUser(db, {
      messageId: rootMessage.id,
      actorUserId: userId,
    })
    if (!threadResult.ok) {
      const status = threadResult.status === 400 || threadResult.status === 403
        ? threadResult.status
        : 404
      return { error: status, message: threadResult.error }
    }
    return { kind: "channel", channelId: threadResult.value.id }
  }

  const canSingleSql =
    typeof (db as unknown as { select?: unknown })?.select === "function"
    && typeof queries.communityRefResolve?.resolveServerRefTargetForMember === "function"
  if (canSingleSql) {
    const resolved = await withD1Retry(
      () =>
        queries.communityRefResolve.resolveServerRefTargetForMember(db, userId, {
          serverRef: parsed.server,
          channelName: parsed.channel,
          threadRootSeq: parsed.threadRootSeq,
        }),
      { route: "community/resolve-ref:server-single" },
    )
    if (resolved.kind === "server_not_found") return { error: 404, message: "server not found" }
    if (resolved.kind === "channel_not_found") {
      return { error: 404, message: `channel not found: ${parsed.channel}` }
    }
    if (resolved.kind === "invalid_thread_parent") {
      return { error: 400, message: "can't start a thread inside a thread or forum post" }
    }
    if (resolved.kind === "root_message_not_found") {
      return { error: 404, message: `no message with seq #${parsed.threadRootSeq} in this channel` }
    }
    if (resolved.kind === "channel") return { kind: "channel", channelId: resolved.channelId }
    if (!opts?.createThreadIfMissing) {
      return { error: 404, message: "thread not found" }
    }
    const threadResult = await createThreadForUser(db, {
      messageId: resolved.rootMessageId,
      actorUserId: userId,
    })
    if (!threadResult.ok) {
      const status = threadResult.status === 400 || threadResult.status === 403
        ? threadResult.status
        : 404
      return { error: status, message: threadResult.error }
    }
    return { kind: "channel", channelId: threadResult.value.id }
  }

  const servers = await withD1Retry(
    () => queries.communityServer.resolveServerByNameForMember(db, userId, parsed.server),
    { route: "community/resolve-ref:server" }
  )
  if (servers.length === 0) return { error: 404, message: "server not found" }
  const serverId = servers[0]!.id

  const matches = await withD1Retry(
    () => queries.communityChannel.resolveChannelByNameForMember(db, serverId, userId, parsed.channel),
    { route: "community/resolve-ref:channel" }
  )
  if (matches.length === 0) return { error: 404, message: `channel not found: ${parsed.channel}` }
  const channel = matches[0]!

  if (parsed.threadRootSeq === undefined) {
    return { kind: "channel", channelId: channel.id }
  }

  // Defense in depth: a thread may only root on a TOP-LEVEL channel — never
  // on a forum post or another thread (that grandchild would defeat the
  // single-level privacy anchor climb and leak a private forum's thread
  // server-wide). This branch is provably unreachable via the current name
  // resolver (`resolveChannelByNameForMember` filters `parent_channel_id IS
  // NULL`, so `channel.parentChannelId` is always null here); it stays as a
  // guard against future changes that widen that resolver, and mirrors what
  // `createThreadForUser` enforces at the DB layer as a last resort.
  if (channel.parentChannelId) {
    return { error: 400, message: "can't start a thread inside a thread or forum post" }
  }

  const rootMessage = await withD1Retry(
    () => queries.communityMessage.getMessageByChannelAndSeq(
      db,
      { channelId: channel.id },
      parsed.threadRootSeq!
    ),
    { route: "community/resolve-ref:root-message" }
  )
  if (!rootMessage || parsed.threadRootSeq === 0) {
    return { error: 404, message: `no message with seq #${parsed.threadRootSeq} in this channel` }
  }

  const existingThread = await withD1Retry(
    () => queries.communityChannel.getThreadChannelByParentMessage(db, channel.id, rootMessage.id),
    { route: "community/resolve-ref:thread" }
  )
  if (existingThread) return { kind: "channel", channelId: existingThread.id }

  if (!opts?.createThreadIfMissing) {
    return { error: 404, message: "thread not found" }
  }

  const threadResult = await createThreadForUser(db, {
    messageId: rootMessage.id,
    actorUserId: userId,
  })
  if (!threadResult.ok) {
    const status = threadResult.status === 400 || threadResult.status === 403
      ? threadResult.status
      : 404
    return { error: status, message: threadResult.error }
  }
  return { kind: "channel", channelId: threadResult.value.id }
}

/**
 * Convert a `resolveTargetForMember` error branch into the JSON error
 * response every agent route returns for it — shared so `send`/`ack`/`read`/
 * `resolve` don't each hand-roll the `{ error, hint? }` shape independently.
 * Callers narrow `resolved` to the error branch (`"error" in resolved`)
 * before calling this.
 */
export function resolveErrorResponse(
  resolved: Extract<TargetResolution, { error: 400 | 403 | 404 }>
): NextResponse {
  return NextResponse.json(
    { error: resolved.message, ...(resolved.hint ? { hint: resolved.hint } : {}) },
    { status: resolved.error }
  )
}
