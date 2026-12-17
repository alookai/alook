import { communityChannelResourceFromStorage, DM_SERVER, formatCanonicalRef, formatHandle, FORUM_ARCHIVE_TAG, GROUP_DM_ID_RE, GROUP_SERVER, isGroupDm, parseNameAndTag, parseRef, WORK_SERVER, type CommunityChannelResource } from "@alook/shared"
import { queries, withD1Retry, type Database } from "@alook/shared/db"
import { requireMessageBearingSurface } from "./channel-write-guard"
import { createThreadForUser } from "./create-channels"
import { guardDmOpen } from "./dm-guard"
import type { ApiFanoutDeps } from "./fanout"
import type { ApiMessageTarget } from "./message-create"
import {
  requireMessageSurfaceAccess,
  requireMessageSurfaceCommunicationAccess,
  type ApiMessageSurfaceAccess,
} from "./permissions"

export type ApiTargetResolution =
  | { kind: "channel"; channelId: string; canonicalRef?: string }
  | { kind: "dm"; channelId: string; otherUserId: string; canonicalRef?: string }
  | { error: 400 | 403 | 404; message: string; hint?: Array<{ id: string; path: string }> }

export interface ApiResolveTargetOpts {
  createDmIfMissing?: boolean
  createThreadIfMissing?: boolean
  callerKind?: "human" | "bot"
  fanoutDeps?: ApiFanoutDeps
}

async function hasWorkThreadActorAccess(
  db: Database,
  userId: string,
  ownerUserId: string | null,
  route: string,
): Promise<boolean> {
  if (!ownerUserId || userId === ownerUserId) return true
  return withD1Retry(
    () => queries.communityWorkThread.isActiveOwnerBot(db, userId, ownerUserId),
    { route },
  )
}

export function resolveTargetErrorResponse(
  resolved: Extract<ApiTargetResolution, { error: 400 | 403 | 404 }>,
): Response {
  return Response.json(
    { error: resolved.message, ...(resolved.hint ? { hint: resolved.hint } : {}) },
    { status: resolved.error },
  )
}

export async function resolveTargetForMember(
  db: Database,
  userId: string,
  ref: string,
  opts?: ApiResolveTargetOpts,
): Promise<ApiTargetResolution> {
  let parsed: ReturnType<typeof parseRef>
  try {
    parsed = parseRef(ref)
  } catch {
    return { error: 400, message: "malformed channel ref" }
  }

  if (parsed.seq !== undefined) {
    return {
      error: 400,
      message: "channel ref must not pin a specific message (#N) — use a separate seq field",
    }
  }

  if (parsed.server === DM_SERVER) {
    if (parsed.threadRootSeq !== undefined) {
      return { error: 404, message: "DM threads are not supported" }
    }
    const handle = parseNameAndTag(parsed.channel)
    if (!handle) {
      return { error: 400, message: "invalid DM handle, expected name#0042" }
    }
    const peer = await queries.user.getUserByNameAndDiscriminator(
      db,
      handle.name,
      handle.discriminator,
    )
    if (!peer) return { error: 404, message: "user not found" }
    const peerId = peer.id
    const dmCanonicalRef =
      formatCanonicalRef({ type: "dm", peerSegment: formatHandle(peer.name, peer.discriminator) }) ?? undefined

    const existing = await queries.communityDm.getDMBetween(db, userId, peerId)
    if (existing) return { kind: "dm", channelId: existing.id, otherUserId: peerId, ...(dmCanonicalRef ? { canonicalRef: dmCanonicalRef } : {}) }
    if (!opts?.createDmIfMissing) return { error: 404, message: "dm not found" }

    const guard = await guardDmOpen(db, userId, peerId, { callerKind: opts.callerKind })
    if (!guard.ok) return { error: guard.status, message: guard.error }
    const dm = await queries.communityDm.createOrGetDM(db, { userId1: userId, userId2: peerId })
    return { kind: "dm", channelId: dm.id, otherUserId: peerId, ...(dmCanonicalRef ? { canonicalRef: dmCanonicalRef } : {}) }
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
      if (resolved.kind === "channel") return { kind: "channel", channelId: resolved.channelId, ...(resolved.canonicalRef ? { canonicalRef: resolved.canonicalRef } : {}) }
      if (resolved.kind === "root_message_not_found") {
        return {
          error: 404,
          message: `no message with seq #${parsed.threadRootSeq} in this channel`,
        }
      }
      if (!opts?.createThreadIfMissing || !opts.fanoutDeps) {
        return { error: 404, message: "thread not found" }
      }
      const threadResult = await createThreadForUser(opts.fanoutDeps, {
        messageId: resolved.rootMessageId,
        actorUserId: userId,
      })
      if (!threadResult.ok) {
        const status =
          threadResult.status === 400 || threadResult.status === 403 ? threadResult.status : 404
        return { error: status, message: threadResult.error }
      }
      return { kind: "channel", channelId: threadResult.value.id, ...(resolved.canonicalRef ? { canonicalRef: resolved.canonicalRef } : {}) }
    }

    const group = await withD1Retry(() => queries.communityChannel.getChannel(db, parsed.channel), {
      route: "community/resolve-ref:group-dm",
    })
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
      () =>
        queries.communityMessage.getMessageByChannelAndSeq(
          db,
          { channelId: group.id },
          parsed.threadRootSeq!,
        ),
      { route: "community/resolve-ref:group-root-message" },
    )
    if (!rootMessage || parsed.threadRootSeq === 0) {
      return {
        error: 404,
        message: `no message with seq #${parsed.threadRootSeq} in this channel`,
      }
    }

    const existingThread = await withD1Retry(
      () => queries.communityChannel.getThreadChannelByParentMessage(db, group.id, rootMessage.id),
      { route: "community/resolve-ref:group-thread" },
    )
    if (existingThread) return { kind: "channel", channelId: existingThread.id }
    if (!opts?.createThreadIfMissing || !opts.fanoutDeps) {
      return { error: 404, message: "thread not found" }
    }

    const threadResult = await createThreadForUser(opts.fanoutDeps, {
      messageId: rootMessage.id,
      actorUserId: userId,
    })
    if (!threadResult.ok) {
      const status =
        threadResult.status === 400 || threadResult.status === 403 ? threadResult.status : 404
      return { error: status, message: threadResult.error }
    }
    return { kind: "channel", channelId: threadResult.value.id }
  }

  if (parsed.server === WORK_SERVER) {
    if (parsed.threadRootSeq !== undefined) {
      return { error: 404, message: "work thread sub-threads are not supported" }
    }
    const canSingleSql =
      typeof (db as unknown as { select?: unknown })?.select === "function"
      && typeof queries.communityRefResolve?.resolveGroupRefTargetForMember === "function"
    let channelId: string
    let ownerUserId: string | null
    if (canSingleSql) {
      const resolved = await withD1Retry(
        () => queries.communityRefResolve.resolveGroupRefTargetForMember(db, userId, { groupId: parsed.channel, channelType: "work_thread" }),
        { route: "community/resolve-ref:work-single" },
      )
      if (resolved.kind !== "channel") return { error: 404, message: "work thread not found" }
      channelId = resolved.channelId
      ownerUserId = resolved.creatorId ?? null
    } else {
      const workThread = await withD1Retry(() => queries.communityWorkThread.getWorkThreadByChannelId(db, parsed.channel), { route: "community/resolve-ref:work-thread" })
      if (
        !workThread
        || (
          workThread.ownerUserId !== userId
          && !(await withD1Retry(() => queries.communityChannel.isChannelMember(db, workThread.channelId, userId, "access"), { route: "community/resolve-ref:work-member" }))
        )
      ) {
        return { error: 404, message: "work thread not found" }
      }
      channelId = workThread.channelId
      ownerUserId = workThread.ownerUserId
    }
    if (!(await hasWorkThreadActorAccess(db, userId, ownerUserId, "community/resolve-ref:work-bot-owner"))) {
      return { error: 404, message: "work thread not found" }
    }
    const canonicalRef = formatCanonicalRef({ type: "work_thread", workThreadId: channelId }) ?? undefined
    return { kind: "channel", channelId, ...(canonicalRef ? { canonicalRef } : {}) }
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
      return {
        error: 404,
        message: `no message with seq #${parsed.threadRootSeq} in this channel`,
      }
    }
    if (resolved.kind === "channel") return { kind: "channel", channelId: resolved.channelId, ...(resolved.canonicalRef ? { canonicalRef: resolved.canonicalRef } : {}) }
    if (!opts?.createThreadIfMissing || !opts.fanoutDeps) {
      return { error: 404, message: "thread not found" }
    }
    const threadResult = await createThreadForUser(opts.fanoutDeps, {
      messageId: resolved.rootMessageId,
      actorUserId: userId,
    })
    if (!threadResult.ok) {
      const status =
        threadResult.status === 400 || threadResult.status === 403 ? threadResult.status : 404
      return { error: status, message: threadResult.error }
    }
    return { kind: "channel", channelId: threadResult.value.id, ...(resolved.canonicalRef ? { canonicalRef: resolved.canonicalRef } : {}) }
  }

  const servers = await withD1Retry(
    () => queries.communityServer.resolveServerByNameForMember(db, userId, parsed.server),
    { route: "community/resolve-ref:server" },
  )
  if (servers.length === 0) return { error: 404, message: "server not found" }
  const serverId = servers[0]!.id

  const matches = await withD1Retry(
    () =>
      queries.communityChannel.resolveChannelByNameForMember(db, serverId, userId, parsed.channel),
    { route: "community/resolve-ref:channel" },
  )
  if (matches.length === 0) return { error: 404, message: `channel not found: ${parsed.channel}` }
  const channel = matches[0]!

  if (parsed.threadRootSeq === undefined) {
    return { kind: "channel", channelId: channel.id }
  }

  if (channel.parentChannelId) {
    return { error: 400, message: "can't start a thread inside a thread or forum post" }
  }

  const rootMessage = await withD1Retry(
    () =>
      queries.communityMessage.getMessageByChannelAndSeq(
        db,
        { channelId: channel.id },
        parsed.threadRootSeq!,
      ),
    { route: "community/resolve-ref:root-message" },
  )
  if (!rootMessage || parsed.threadRootSeq === 0) {
    return {
      error: 404,
      message: `no message with seq #${parsed.threadRootSeq} in this channel`,
    }
  }

  const existingThread = await withD1Retry(
    () => queries.communityChannel.getThreadChannelByParentMessage(db, channel.id, rootMessage.id),
    { route: "community/resolve-ref:thread" },
  )
  if (existingThread) return { kind: "channel", channelId: existingThread.id }
  if (!opts?.createThreadIfMissing || !opts.fanoutDeps) {
    return { error: 404, message: "thread not found" }
  }

  const threadResult = await createThreadForUser(opts.fanoutDeps, {
    messageId: rootMessage.id,
    actorUserId: userId,
  })
  if (!threadResult.ok) {
    const status =
      threadResult.status === 400 || threadResult.status === 403 ? threadResult.status : 404
    return { error: status, message: threadResult.error }
  }
  return { kind: "channel", channelId: threadResult.value.id }
}

interface ApiResolvedMessageChannel {
  id: string
  type: string | null
  serverId: string | null
  parentChannelId: string | null
  parentMessageId: string | null
}

export type ApiResolveMessageRefResult =
  | { ok: true; messageId: string; channelId: string; channel?: ApiResolvedMessageChannel }
  | { ok: false; status: number; error: string }

export async function resolveMessageRefForBot(
  db: Database,
  userId: string,
  raw: unknown,
  opts: { requireSurfaceAccess: boolean },
): Promise<ApiResolveMessageRefResult> {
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

  const isRealDb = typeof (db as unknown as { select?: unknown })?.select === "function"
  if (opts.requireSurfaceAccess && isRealDb) {
    const [access, message] = await Promise.all([
      requireMessageSurfaceAccess(db, resolved.channelId, userId),
      queries.communityMessage.getMessageIdentityByChannelAndSeq(
        db,
        { channelId: resolved.channelId },
        seq,
      ),
    ])
    if (!access.ok) return { ok: false, status: access.status, error: access.error }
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

  let channel: ApiResolvedMessageChannel | undefined
  if (opts.requireSurfaceAccess) {
    const access = await requireMessageSurfaceAccess(db, resolved.channelId, userId)
    if (!access.ok) return { ok: false, status: access.status, error: access.error }
    if (access.value.channel) {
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

export async function readArchivedForumPost(
  db: Database,
  viewerId: string,
  channel: Pick<CommunityChannelResource, "type" | "serverId" | "parentChannelId" | "parentMessageId">,
  prefetchedParent?: NonNullable<Awaited<ReturnType<typeof queries.communityChannel.getChannel>>> | null,
) {
  const { serverId, parentChannelId, parentMessageId } = channel
  if (channel.type !== "thread" || !serverId || !parentChannelId || !parentMessageId) {
    return undefined
  }
  let parent = prefetchedParent ?? undefined
  if (!parent) {
    const access = await requireMessageSurfaceAccess(db, parentChannelId, viewerId)
    if (!access.ok || access.value.surface !== "channel") return undefined
    parent = access.value.channel
  }
  if (
    parent.type !== "forum"
    || parent.serverId !== serverId
    || parent.parentChannelId
    || parent.archived
  ) {
    return undefined
  }
  let opener: Awaited<ReturnType<typeof queries.communityMessage.getMessagesByIdsInScope>>[number] | undefined
  let tags: string[]
  if (
    typeof (db as unknown as { select?: unknown })?.select === "function"
    && typeof queries.communityBatchEntryReads?.batchReadArchivedForumPostOpenerAndTags === "function"
  ) {
    const batched = await withD1Retry(
      () =>
        queries.communityBatchEntryReads.batchReadArchivedForumPostOpenerAndTags(
          db,
          parentChannelId,
          parentMessageId,
        ),
      { route: "community/archived-forum-opener" },
    )
    opener = batched.opener ?? undefined
    tags = batched.tags
  } else {
    const [fetchedOpener] = await withD1Retry(
      () =>
        queries.communityMessage.getMessagesByIdsInScope(db, [parentMessageId], {
          channelId: parentChannelId,
        }),
      { route: "community/archived-forum-opener" },
    )
    opener = fetchedOpener
    if (!opener || opener.deletedAt) return undefined
    const openerId = opener.id
    tags = await withD1Retry(() => queries.communityMessageTag.listTagsForMessage(db, openerId), {
      route: "community/archived-forum-tags",
    })
  }
  if (!opener || opener.deletedAt) return undefined
  if (!tags.includes(FORUM_ARCHIVE_TAG)) return undefined
  return { parent: communityChannelResourceFromStorage(parent), opener, tags }
}

export type ApiMessageTargetDescriptor =
  | { id: string; ref?: undefined }
  | {
      ref: string
      id?: undefined
      createDmIfMissing?: boolean
      createThreadIfMissing?: boolean
      fanoutDeps?: ApiFanoutDeps
    }

export interface ApiDoorTarget {
  target: ApiMessageTarget
  isDm: boolean
  access: ApiMessageSurfaceAccess
  canonicalRef?: string
  archivedForumPost?: NonNullable<Awaited<ReturnType<typeof readArchivedForumPost>>>
}

export type ApiDoorResult<T> =
  | { ok: true; value: T }
  | { ok: false; status: number; error: string; hint?: unknown }

export async function resolveMessageTarget(
  db: Database,
  userId: string,
  descriptor: ApiMessageTargetDescriptor,
  callerKind: "human" | "bot",
  intent: "read" | "communicate" = "read",
  opts?: { computeCanSend?: boolean },
): Promise<ApiDoorResult<ApiDoorTarget>> {
  let channelId: string
  let canonicalRef: string | undefined
  if (descriptor.ref !== undefined) {
    const resolved = await resolveTargetForMember(db, userId, descriptor.ref, {
      createDmIfMissing: descriptor.createDmIfMissing,
      createThreadIfMissing: descriptor.createThreadIfMissing,
      callerKind,
      fanoutDeps: descriptor.fanoutDeps,
    })
    if ("error" in resolved) {
      return { ok: false, status: resolved.error, error: resolved.message, hint: resolved.hint }
    }
    channelId = resolved.channelId
    canonicalRef = resolved.canonicalRef
  } else {
    channelId = descriptor.id
  }

  const access =
    intent === "communicate"
      ? await requireMessageSurfaceCommunicationAccess(db, channelId, userId)
      : await requireMessageSurfaceAccess(db, channelId, userId, opts)
  if (!access.ok) return access

  if (access.value.surface === "dm") {
    return {
      ok: true,
      value: {
        target: { kind: "dm", channelId, otherUserId: access.value.dm.otherUserId },
        isDm: true,
        access: access.value,
        ...(canonicalRef ? { canonicalRef } : {}),
      },
    }
  }

  if (access.value.surface === "group_dm") {
    return {
      ok: true,
      value: {
        target: { kind: "group_dm", channelId },
        isDm: false,
        access: access.value,
        ...(canonicalRef ? { canonicalRef } : {}),
      },
    }
  }

  if (access.value.surface === "work_thread") {
    if (callerKind === "bot") {
      const workThread = await withD1Retry(
        () => queries.communityWorkThread.getWorkThreadByChannelId(db, channelId),
        { route: "community/resolve-ref:work-target-meta" },
      )
      if (
        !workThread
        || !(await hasWorkThreadActorAccess(db, userId, workThread.ownerUserId, "community/resolve-ref:work-target-bot-owner"))
      ) {
        return { ok: false, status: 404, error: "work thread not found" }
      }
    }
    return {
      ok: true,
      value: {
        target: { kind: "work_thread", channelId },
        isDm: false,
        access: access.value,
        ...(canonicalRef ? { canonicalRef } : {}),
      },
    }
  }

  const channel = access.value.channel
  const bearing = requireMessageBearingSurface(channel.type)
  if (!bearing.ok) return { ok: false, status: bearing.status, error: bearing.error }

  let archivedForumPost: Awaited<ReturnType<typeof readArchivedForumPost>>
  if (channel.archived) {
    archivedForumPost = await readArchivedForumPost(
      db,
      userId,
      channel,
      access.value.parentChannel,
    )
    if (!archivedForumPost) return { ok: false, status: 403, error: "channel is archived" }
  }

  const target: ApiMessageTarget = channel.parentChannelId
    ? {
        kind: "thread",
        channelId,
        parentChannelId: channel.parentChannelId,
        serverId: channel.serverId,
      }
    : channel.type === "forum"
      ? { kind: "forum", channelId, serverId: channel.serverId }
      : { kind: "channel", channelId, serverId: channel.serverId }

  return {
    ok: true,
    value: {
      target,
      isDm: false,
      access: access.value,
      ...(canonicalRef ? { canonicalRef } : {}),
      ...(archivedForumPost ? { archivedForumPost } : {}),
    },
  }
}
