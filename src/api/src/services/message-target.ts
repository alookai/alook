import {
  channelCreation,
  communityChannelResourceFromStorage,
  CommunityResourceWsEventSchema,
  DM_SERVER,
  FORUM_ARCHIVE_TAG,
  GROUP_DM_ID_RE,
  GROUP_SERVER,
  isDm,
  isGroupDm,
  isMessageBearingSurface,
  isUniqueConstraintError,
  MAX_CHANNEL_NAME_LENGTH,
  parseNameAndTag,
  parseRef,
  PARTICIPANT_SOURCE,
  queries,
  withD1Retry,
  WS_EVENTS,
  type CommunityChannelResource,
  type CreationTrait,
  type Database,
} from "@alook/shared"
import { fanOutToChannel, type ApiFanoutDeps } from "./fanout"
import { generateApiId } from "./member-dto"
import {
  createCommunityMessage,
  type ApiCreateMessageResult,
  type ApiIncomingMessageBody,
  type ApiMessageTarget,
} from "./message-create"
import type { ApiDispatchDeps } from "./message-dispatcher"
import {
  canCommunicateInServerChannel,
  requireChannelMember,
  requireMessageSurfaceAccess,
  requireMessageSurfaceCommunicationAccess,
  requireNotBlocked,
  type ApiMessageSurfaceAccess,
} from "./permissions"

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
  const peer = await queries.user.getUserInternal(db, peerId)
  if (!peer || peer.deletedAt !== null) {
    return { ok: false, status: 404, error: "user not found", code: "user_not_found" }
  }
  const blocked = await requireNotBlocked(db, senderId, peerId)
  if (!blocked.ok) {
    return { ok: false, status: 403, error: blocked.error, code: "blocked" }
  }
  const accepted = await queries.communityFriendship.areFriends(db, senderId, peerId)
  if (!accepted) {
    if (peer.isBot === true && callerKind === "human") {
      return { ok: false, status: 404, error: "user not found", code: "user_not_found" }
    }
    return { ok: false, status: 403, error: "not friends", code: "not_friends" }
  }
  return { ok: true }
}

function requireMessageBearingSurface(
  channelType: string | null | undefined,
): { ok: true } | { ok: false; status: 400; error: string } {
  if (isDm(channelType)) {
    return {
      ok: false,
      status: 400,
      error:
        "this is a direct message — address it through the canonical channel door (/api/community/channels/[id]/*), which dispatches DM block checks by surface trait.",
    }
  }
  if (isMessageBearingSurface(channelType)) return { ok: true }
  return { ok: false, status: 400, error: "cannot post a message here" }
}

async function createWithCollisionPolicy<T>(
  creation: CreationTrait,
  handlers: {
    attempt: () => Promise<T>
    refetchWinner?: () => Promise<T | null>
    onReject?: () => { status: 400 | 409; error: string }
  },
): Promise<{ ok: true; value: T } | { ok: false; status: 400 | 409; error: string }> {
  if (creation === "get-or-create") {
    try {
      return { ok: true, value: await handlers.attempt() }
    } catch (err) {
      if (isUniqueConstraintError(err) && handlers.refetchWinner) {
        const winner = await handlers.refetchWinner()
        if (winner !== null) return { ok: true, value: winner }
      }
      throw err
    }
  }
  try {
    return { ok: true, value: await handlers.attempt() }
  } catch (err) {
    if (isUniqueConstraintError(err)) {
      return {
        ok: false,
        ...(handlers.onReject?.() ?? {
          status: 409,
          error: "a channel with this name already exists",
        }),
      }
    }
    throw err
  }
}

export async function createThreadForUser(
  deps: ApiFanoutDeps,
  params: { messageId: string; actorUserId: string; name?: unknown },
): Promise<
  | { ok: true; value: Awaited<ReturnType<typeof queries.communityChannel.createChannel>> }
  | { ok: false; status: number; error: string }
> {
  const { db } = deps
  const { messageId, actorUserId } = params

  const message = await queries.communityMessage.getMessage(db, messageId)
  if (!message || message.deletedAt) return { ok: false, status: 404, error: "message not found" }
  if (!message.channelId) return { ok: false, status: 400, error: "message is not in a channel" }

  const auth = await requireChannelMember(db, message.channelId, actorUserId)
  if (!auth.ok) return { ok: false, status: auth.status, error: auth.error }
  const channel = auth.value

  if (channel.parentChannelId) {
    return {
      ok: false,
      status: 400,
      error: "can't start a thread on a message in a thread or forum post",
    }
  }

  const bearing = requireMessageBearingSurface(channel.type)
  if (!bearing.ok) return { ok: false, status: bearing.status, error: bearing.error }

  if (channel.serverId) {
    const canPost = await canCommunicateInServerChannel(db, channel, actorUserId)
    if (!canPost) return { ok: false, status: 403, error: "This channel is read-only" }
  }

  let name: string
  if (params.name === undefined) {
    const source = message.content?.trim() ?? ""
    name = source ? source.slice(0, 40) : "Thread"
  } else {
    if (typeof params.name !== "string") return { ok: false, status: 400, error: "name is required" }
    name = params.name.trim()
    if (!name || name.length > MAX_CHANNEL_NAME_LENGTH) {
      return { ok: false, status: 400, error: `name must be 1-${MAX_CHANNEL_NAME_LENGTH} characters` }
    }
  }

  const existingThread = await queries.communityChannel.getThreadChannelByParentMessage(
    db,
    message.channelId,
    messageId,
  )
  if (existingThread) return { ok: true, value: existingThread }

  const seedRows: {
    userId: string
    source: typeof PARTICIPANT_SOURCE.SPOKE | typeof PARTICIPANT_SOURCE.ADDED
  }[] = [{ userId: actorUserId, source: PARTICIPANT_SOURCE.SPOKE }]
  if (message.authorId !== actorUserId) {
    const authorStillMember = await requireChannelMember(db, message.channelId, message.authorId)
    if (authorStillMember.ok) {
      seedRows.push({ userId: message.authorId, source: PARTICIPANT_SOURCE.ADDED })
    }
  }

  let createdByThisAttempt = false
  const threadResult = await createWithCollisionPolicy(channelCreation("thread"), {
    attempt: async () => {
      const created = await queries.communityChannel.createChannel(db, {
        serverId: channel.serverId,
        parentChannelId: message.channelId!,
        parentMessageId: messageId,
        name,
        type: "thread",
        creatorId: actorUserId,
        initialParticipants: seedRows,
      })
      createdByThisAttempt = true
      return created
    },
    refetchWinner: () =>
      queries.communityChannel.getThreadChannelByParentMessage(db, message.channelId!, messageId),
  })

  if (!threadResult.ok) return { ok: false, status: 404, error: "thread not found" }
  const childChannel = threadResult.value
  if (createdByThisAttempt) {
    const event = {
      type: WS_EVENTS.CHILD_CHANNEL_CREATE,
      parentChannelId: message.channelId,
      channel: communityChannelResourceFromStorage(childChannel),
      parentMessageId: messageId,
    }
    void fanOutToChannel(deps, message.channelId, CommunityResourceWsEventSchema.parse(event))
  }

  return { ok: true, value: childChannel }
}

type CreateMessageSuccess = Extract<ApiCreateMessageResult, { ok: true }>

export type ApiCreateMessageWithThreadResult =
  | {
      ok: true
      message: CreateMessageSuccess["row"]
      attachments: CreateMessageSuccess["attachments"]
      authorResourceProfile?: CreateMessageSuccess["authorResourceProfile"]
      thread: Awaited<ReturnType<typeof queries.communityChannel.createChannel>>
      deduped?: boolean
    }
  | { ok: false; status: number; error: string }

export async function createMessageWithThread(
  deps: ApiDispatchDeps,
  params: {
    authorId: string
    authorKind: "human" | "bot"
    parentChannelId: string
    serverId: string
    body: ApiIncomingMessageBody
    threadName?: string
    attachmentIds?: string[]
    clientNonce?: string
    skipNoncePrecheck?: boolean
    expectedSeq?: number
    initialSeq?: number
    source?: "cli" | "daemon-http" | "web"
    embeds?: string
  },
): Promise<ApiCreateMessageWithThreadResult> {
  const { db } = deps
  const content = typeof params.body.content === "string" ? params.body.content : ""
  const threadName = (params.threadName?.trim() || content.trim() || "thread").slice(
    0,
    MAX_CHANNEL_NAME_LENGTH,
  )
  const threadId = generateApiId()
  const created = await createCommunityMessage(deps, {
    authorId: params.authorId,
    authorKind: params.authorKind,
    target: { kind: "forum", channelId: params.parentChannelId, serverId: params.serverId },
    body: params.body,
    source: params.source,
    attachmentIds: params.attachmentIds,
    clientNonce: params.clientNonce,
    ...(params.skipNoncePrecheck ? { skipNoncePrecheck: true } : {}),
    expectedSeq: params.expectedSeq,
    ...(params.initialSeq !== undefined ? { initialSeq: params.initialSeq } : {}),
    embeds: params.embeds,
    forumThread: {
      id: threadId,
      serverId: params.serverId,
      name: threadName,
    },
  })
  if (!created.ok) return { ok: false, status: created.status, error: created.error }
  const childChannel = await queries.communityChannel.getThreadChannelByParentMessage(
    db,
    params.parentChannelId,
    created.row.id,
  )
  if (!childChannel) throw new Error("committed forum opener is missing its thread")

  return {
    ok: true,
    message: created.row,
    attachments: created.attachments,
    ...(created.authorResourceProfile ? { authorResourceProfile: created.authorResourceProfile } : {}),
    thread: childChannel,
    ...(created.deduped ? { deduped: true } : {}),
  }
}

export type ApiTargetResolution =
  | { kind: "channel"; channelId: string }
  | { kind: "dm"; channelId: string; otherUserId: string }
  | { error: 400 | 403 | 404; message: string; hint?: Array<{ id: string; path: string }> }

export async function resolveTargetForMember(
  deps: ApiFanoutDeps,
  userId: string,
  ref: string,
  opts?: { createDmIfMissing?: boolean; createThreadIfMissing?: boolean; callerKind?: "human" | "bot" },
): Promise<ApiTargetResolution> {
  const { db } = deps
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
    if (!handle) return { error: 400, message: "invalid DM handle, expected name#0042" }
    const peer = await queries.user.getUserByNameAndDiscriminator(
      db,
      handle.name,
      handle.discriminator,
    )
    if (!peer) return { error: 404, message: "user not found" }
    const existing = await queries.communityDm.getDMBetween(db, userId, peer.id)
    if (existing) return { kind: "dm", channelId: existing.id, otherUserId: peer.id }
    if (!opts?.createDmIfMissing) return { error: 404, message: "dm not found" }
    const guard = await guardDmOpen(db, userId, peer.id, { callerKind: opts.callerKind })
    if (!guard.ok) return { error: guard.status, message: guard.error }
    const dm = await queries.communityDm.createOrGetDM(db, { userId1: userId, userId2: peer.id })
    return { kind: "dm", channelId: dm.id, otherUserId: peer.id }
  }

  if (parsed.server === GROUP_SERVER) {
    if (!GROUP_DM_ID_RE.test(parsed.channel)) {
      return { error: 400, message: "invalid group ref, expected /.group/<8-char-id>" }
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
    if (parsed.threadRootSeq === undefined) return { kind: "channel", channelId: group.id }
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
      return { error: 404, message: `no message with seq #${parsed.threadRootSeq} in this channel` }
    }
    const existingThread = await withD1Retry(
      () => queries.communityChannel.getThreadChannelByParentMessage(db, group.id, rootMessage.id),
      { route: "community/resolve-ref:group-thread" },
    )
    if (existingThread) return { kind: "channel", channelId: existingThread.id }
    if (!opts?.createThreadIfMissing) return { error: 404, message: "thread not found" }
    const threadResult = await createThreadForUser(deps, {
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

  const servers = await withD1Retry(
    () => queries.communityServer.resolveServerByNameForMember(db, userId, parsed.server),
    { route: "community/resolve-ref:server" },
  )
  if (servers.length === 0) return { error: 404, message: "server not found" }
  const serverId = servers[0]!.id

  const matches = await withD1Retry(
    () => queries.communityChannel.resolveChannelByNameForMember(db, serverId, userId, parsed.channel),
    { route: "community/resolve-ref:channel" },
  )
  if (matches.length === 0) return { error: 404, message: `channel not found: ${parsed.channel}` }
  const channel = matches[0]!

  if (parsed.threadRootSeq === undefined) return { kind: "channel", channelId: channel.id }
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
    return { error: 404, message: `no message with seq #${parsed.threadRootSeq} in this channel` }
  }

  const existingThread = await withD1Retry(
    () => queries.communityChannel.getThreadChannelByParentMessage(db, channel.id, rootMessage.id),
    { route: "community/resolve-ref:thread" },
  )
  if (existingThread) return { kind: "channel", channelId: existingThread.id }
  if (!opts?.createThreadIfMissing) return { error: 404, message: "thread not found" }

  const threadResult = await createThreadForUser(deps, {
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

async function readArchivedForumPost(
  db: Database,
  viewerId: string,
  channel: Pick<CommunityChannelResource, "type" | "serverId" | "parentChannelId" | "parentMessageId">,
) {
  const { serverId, parentChannelId, parentMessageId } = channel
  if (channel.type !== "thread" || !serverId || !parentChannelId || !parentMessageId) return
  const access = await requireMessageSurfaceAccess(db, parentChannelId, viewerId)
  if (!access.ok || access.value.surface !== "channel") return
  const parent = access.value.channel
  if (parent.type !== "forum" || parent.serverId !== serverId || parent.parentChannelId || parent.archived) {
    return
  }
  const [opener] = await withD1Retry(
    () =>
      queries.communityMessage.getMessagesByIdsInScope(db, [parentMessageId], {
        channelId: parentChannelId,
      }),
    { route: "community/archived-forum-opener" },
  )
  if (!opener || opener.deletedAt) return
  const tags = await withD1Retry(
    () => queries.communityMessageTag.listTagsForMessage(db, opener.id),
    { route: "community/archived-forum-tags" },
  )
  if (!tags.includes(FORUM_ARCHIVE_TAG)) return
  return { parent: communityChannelResourceFromStorage(parent), opener, tags }
}

export type ApiMessageTargetDescriptor =
  | { id: string; ref?: undefined }
  | {
      ref: string
      id?: undefined
      createDmIfMissing?: boolean
      createThreadIfMissing?: boolean
    }

export interface ApiDoorTarget {
  target: ApiMessageTarget
  isDm: boolean
  access: ApiMessageSurfaceAccess
  archivedForumPost?: NonNullable<Awaited<ReturnType<typeof readArchivedForumPost>>>
}

export async function resolveMessageTarget(
  deps: ApiFanoutDeps,
  userId: string,
  descriptor: ApiMessageTargetDescriptor,
  callerKind: "human" | "bot",
  intent: "read" | "communicate" = "read",
): Promise<
  | { ok: true; value: ApiDoorTarget }
  | { ok: false; status: number; error: string; hint?: unknown }
> {
  const { db } = deps
  let channelId: string

  if (descriptor.ref !== undefined) {
    const resolved = await resolveTargetForMember(deps, userId, descriptor.ref, {
      createDmIfMissing: descriptor.createDmIfMissing,
      createThreadIfMissing: descriptor.createThreadIfMissing,
      callerKind,
    })
    if ("error" in resolved) {
      return { ok: false, status: resolved.error, error: resolved.message, hint: resolved.hint }
    }
    channelId = resolved.channelId
  } else {
    channelId = descriptor.id
  }

  const access =
    intent === "communicate"
      ? await requireMessageSurfaceCommunicationAccess(db, channelId, userId)
      : await requireMessageSurfaceAccess(db, channelId, userId)
  if (!access.ok) return access

  if (access.value.surface === "dm") {
    return {
      ok: true,
      value: {
        target: { kind: "dm", channelId, otherUserId: access.value.dm.otherUserId },
        isDm: true,
        access: access.value,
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
      },
    }
  }

  const channel = access.value.channel
  const bearing = requireMessageBearingSurface(channel.type)
  if (!bearing.ok) return { ok: false, status: bearing.status, error: bearing.error }

  let archivedForumPost: Awaited<ReturnType<typeof readArchivedForumPost>>
  if (channel.archived) {
    archivedForumPost = await readArchivedForumPost(db, userId, channel)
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
      ...(archivedForumPost ? { archivedForumPost } : {}),
    },
  }
}
