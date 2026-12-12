import {
  queries,
  evaluateChannelCapability,
  evaluateServerCapability,
  isChannelBotDefaultPermission,
  isChannelPostingPolicy,
  isChannelType,
  normalizeServerPolicy,
  channelCreation,
  MAX_CHANNEL_NAME_LENGTH,
  MAX_CHANNEL_TOPIC_LENGTH,
  WS_EVENTS,
  slugify,
  PARTICIPANT_SOURCE,
  CommunityResourceWsEventSchema,
  communityChannelResourceFromStorage,
  type ChannelBotDefaultPermission,
  type ChannelPostingPolicy,
  type ChannelType,
  type StoredChannelType,
  type Database,
} from "@alook/shared"
import { fanOutToServerMembers, fanOutToChannel } from "@/lib/community/server/fanout.server"
import { createWithCollisionPolicy } from "@/lib/community/channels/create-collision"
import {
  canCommunicateInServerChannel,
  requireServerMember,
  requireChannelMember,
  requireMessageSurfaceAccess,
} from "@/lib/community/server/permissions.server"
import { requireMessageBearingSurface } from "@/lib/community/channels/channel-write-guard"
import { guardDmOpen } from "@/lib/community/server/dm-guard.server"
import { createCommunityMessage, type IncomingMessageBody } from "@/lib/community/server/message-handler.server"
import { nanoid } from "nanoid"

/**
 * Text/forum names reject collisions. Threads get-or-create by root-message
 * anchor; DMs get-or-create by user-pair identity. Keep those key spaces distinct.
 */

export type CommunityOperationResult<T, EStatus extends number = number> =
  | { ok: true; value: T }
  | { ok: false; status: EStatus; error: string }

export async function createServerChannelForUser(
  db: Database,
  params: {
    serverId: string
    actorUserId: string
    name?: unknown
    type?: unknown
    categoryId?: unknown
    topic?: unknown
    postingPolicy?: unknown
    botDefaultPermission?: unknown
    memberIds?: unknown
  },
): Promise<CommunityOperationResult<ReturnType<typeof communityChannelResourceFromStorage>>> {
  const { serverId, actorUserId } = params

  const auth = await requireServerMember(db, serverId, actorUserId)
  if (!auth.ok) return { ok: false, status: auth.status, error: auth.error }
  const member = auth.value!

  if (!params.name || typeof params.name !== "string") {
    return { ok: false, status: 400, error: "name is required" }
  }
  const trimmed = params.name.trim()
  if (!trimmed || trimmed.length > MAX_CHANNEL_NAME_LENGTH) {
    return { ok: false, status: 400, error: `name must be 1-${MAX_CHANNEL_NAME_LENGTH} characters` }
  }
  const name = slugify(trimmed)
  if (!name) {
    return { ok: false, status: 400, error: "name is required" }
  }
  if (params.type !== undefined && !isChannelType(params.type)) {
    return { ok: false, status: 400, error: "type must be 'text' or 'forum'" }
  }
  const type = params.type as ChannelType | undefined
  if (params.topic !== undefined) {
    if (typeof params.topic !== "string") return { ok: false, status: 400, error: "topic must be a string" }
    if (params.topic.length > MAX_CHANNEL_TOPIC_LENGTH) {
      return { ok: false, status: 400, error: `topic must be ≤ ${MAX_CHANNEL_TOPIC_LENGTH} characters` }
    }
  }
  const topic = params.topic as string | undefined
  let postingPolicy: ChannelPostingPolicy | undefined
  if (params.postingPolicy !== undefined) {
    if (!isChannelPostingPolicy(params.postingPolicy)) {
      return { ok: false, status: 400, error: "postingPolicy must be 'everyone' or 'admins_only'" }
    }
    postingPolicy = params.postingPolicy
  }
  let botDefaultPermission: ChannelBotDefaultPermission | undefined
  if (params.botDefaultPermission !== undefined) {
    if (!isChannelBotDefaultPermission(params.botDefaultPermission)) {
      return { ok: false, status: 400, error: "botDefaultPermission must be 'write', 'read', or 'none'" }
    }
    botDefaultPermission = params.botDefaultPermission
  }
  const categoryId = typeof params.categoryId === "string" ? params.categoryId : undefined
  let initialMemberIds: string[] = []
  if (params.memberIds !== undefined) {
    if (!Array.isArray(params.memberIds) || !params.memberIds.every((id) => typeof id === "string" && id.trim().length > 0)) {
      return { ok: false, status: 400, error: "memberIds must be an array of non-empty user IDs" }
    }
    initialMemberIds = [...new Set(params.memberIds.map((id) => id.trim()).filter((id) => id !== actorUserId))]
  }

  let isPrivateCategory = false
  if (categoryId) {
    const category = await queries.communityCategory.getCategory(db, categoryId)
    if (!category || category.serverId !== serverId) {
      return { ok: false, status: 404, error: "category not found" }
    }
    isPrivateCategory = !!category.private
  }

  const serverRow = await queries.communityServer.getServer(db, serverId)
  if (!serverRow) {
    return { ok: false, status: 404, error: "server not found" }
  }
  const canCreate = evaluateServerCapability(
    { userId: actorUserId, role: member.role },
    isPrivateCategory ? "server.create_private_channel" : "server.create_public_channel",
    { policy: normalizeServerPolicy(serverRow) },
  )
  if (!canCreate) {
    return { ok: false, status: 403, error: "admin permission required" }
  }
  if (postingPolicy === "admins_only" || (botDefaultPermission !== undefined && botDefaultPermission !== "write")) {
    const canSetPolicy = evaluateChannelCapability(
      { userId: actorUserId, role: member.role },
      "channel.manage_posting_policy",
      { isPrivate: isPrivateCategory, isCreator: true, isChannelMember: true },
    )
    if (!canSetPolicy) {
      return { ok: false, status: 403, error: "admin permission required" }
    }
  }

  if (initialMemberIds.length > 0) {
    if (!isPrivateCategory) {
      return { ok: false, status: 400, error: "memberIds is only supported for private channels" }
    }
    const existingMembers = await queries.communityMember.getMembersByUserIds(db, serverId, initialMemberIds)
    const validIds = new Set(existingMembers.map((row) => row.userId))
    if (initialMemberIds.some((id) => !validIds.has(id))) {
      return { ok: false, status: 400, error: "user is not a member of this server" }
    }
    const restrictedBots = await queries.communityMember.findRestrictedBotsForPrivateChannelAdd(db, {
      serverId,
      channelCreatorId: actorUserId,
      candidateUserIds: initialMemberIds,
      plannedMemberUserIds: [actorUserId, ...initialMemberIds],
    })
    if (restrictedBots.size > 0) {
      return {
        ok: false,
        status: 403,
        error: "This bot's owner only allows adding it to private channels they are in",
      }
    }
  }

  const effectiveType: StoredChannelType = type === "forum" ? "forum" : "text"
  const createResult = await createWithCollisionPolicy(channelCreation(effectiveType), {
    attempt: () => queries.communityChannel.createChannel(db, {
      serverId,
      categoryId: categoryId || null,
      name,
      type,
      topic,
      ...(postingPolicy ? { postingPolicy } : {}),
      ...(botDefaultPermission ? { botDefaultPermission } : {}),
      creatorId: actorUserId,
    }),
    onReject: () => ({ status: 409, error: "a channel with this name already exists" }),
  })
  if (!createResult.ok) return { ok: false, status: createResult.status, error: createResult.error }
  const row = createResult.value

  if (isPrivateCategory) {
    await Promise.all([
      queries.communityChannel.createChannelMember(db, {
        channelId: row.id,
        userId: actorUserId,
        addedBy: actorUserId,
      }),
      ...initialMemberIds.map((memberUserId) =>
        queries.communityChannel.createChannelMember(db, {
          channelId: row.id,
          userId: memberUserId,
          addedBy: actorUserId,
        }),
      ),
    ])
  }

  const channel = communityChannelResourceFromStorage(row)
  const event = CommunityResourceWsEventSchema.parse({ type: WS_EVENTS.CHANNEL_CREATE, serverId, channel })

  if (isPrivateCategory) {
    await fanOutToChannel(row.id, event)
  } else {
    await fanOutToServerMembers(serverId, event)
  }

  return { ok: true, value: channel }
}

export async function createDmForUser(
  db: Database,
  params: { actorUserId: string; peerUserId?: unknown },
): Promise<CommunityOperationResult<Awaited<ReturnType<typeof queries.communityDm.createOrGetDM>>>> {
  if (!params.peerUserId || typeof params.peerUserId !== "string") {
    return { ok: false, status: 400, error: "userId is required" }
  }

  // Default callerKind ("human") — 404-on-friend-failure preserved exactly.
  const guard = await guardDmOpen(db, params.actorUserId, params.peerUserId)
  if (!guard.ok) return { ok: false, status: guard.status, error: guard.error }

  const dm = await queries.communityDm.createOrGetDM(db, {
    userId1: params.actorUserId,
    userId2: params.peerUserId,
  })

  return { ok: true, value: dm }
}

/**
 * Create-or-get a thread rooted on a top-level channel message (get-or-create by
 * the root message anchor). Folds the former messages/[id]/threads POST body but
 * unifies its behavior with the send-path thread create: the legacy route
 * hand-rolled a 409 "already has a thread" pre-check; that 409 was never a
 * consumed signal (no caller branched on it — Ingaborg #472), so the trait's
 * get-or-create (return the existing thread) is strictly more useful. One thread
 * semantics now, shared with resolve-ref's createThreadIfMissing.
 */
export async function createThreadForUser(
  db: Database,
  params: { messageId: string; actorUserId: string; name?: unknown },
): Promise<CommunityOperationResult<Awaited<ReturnType<typeof queries.communityChannel.createChannel>>>> {
  const { messageId, actorUserId } = params

  const message = await queries.communityMessage.getMessage(db, messageId)
  if (!message || message.deletedAt) return { ok: false, status: 404, error: "message not found" }
  if (!message.channelId) return { ok: false, status: 400, error: "message is not in a channel" }

  const auth = await requireMessageSurfaceAccess(db, message.channelId, actorUserId)
  if (!auth.ok) return { ok: false, status: auth.status, error: auth.status === 404 ? "message not found" : auth.error }
  if (auth.value.surface === "work_thread") {
    return { ok: false, status: 400, error: "work threads do not support child threads" }
  }
  const channel = auth.value.channel

  // Threads may only root on a TOP-LEVEL channel's message (privacy anchor climb
  // can't resolve a grandchild). The UI already forbids this; enforce on the API.
  if (channel.parentChannelId) {
    return { ok: false, status: 400, error: "can't start a thread on a message in a thread or forum post" }
  }

  // A thread roots on a real message → the anchor's channel must be message-bearing
  // (a `forum` top-level is a post index, not a message surface).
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

  // Get-or-create by the root-message anchor, matching the send-path exactly
  // (resolve-ref createThreadIfMissing) — ONE thread semantics on BOTH axes,
  // result AND side effects. Probe for the existing thread first and early-return
  // it with ZERO seed/fan-out (Ingaborg #478): the participant seed + the
  // CHILD_CHANNEL_CREATE broadcast are FRESH-CREATE side effects. Running them on
  // a re-select would emit a spurious "new child channel" broadcast every time a
  // message that already has a thread is re-created (the former 409 route errored
  // before any side effect; the send-path early-returns). The createWithCollisionPolicy
  // below still guards the concurrent-create race (two creators past this probe
  // at once → the loser hits the unique index → refetchWinner), and that rare
  // re-select is side-effect-free for the same reason.
  const existingThread = await queries.communityChannel.getThreadChannelByParentMessage(db, message.channelId, messageId)
  if (existingThread) return { ok: true, value: existingThread }

  const seedRows: { userId: string; source: typeof PARTICIPANT_SOURCE.SPOKE | typeof PARTICIPANT_SOURCE.ADDED }[] = [
    { userId: actorUserId, source: PARTICIPANT_SOURCE.SPOKE },
  ]
  if (message.authorId !== actorUserId) {
    const authorStillMember = await requireChannelMember(db, message.channelId, message.authorId)
    if (authorStillMember.ok) seedRows.push({ userId: message.authorId, source: PARTICIPANT_SOURCE.ADDED })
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
    refetchWinner: () => queries.communityChannel.getThreadChannelByParentMessage(db, message.channelId!, messageId),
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
    void fanOutToChannel(message.channelId, CommunityResourceWsEventSchema.parse(event))
  }

  return { ok: true, value: childChannel }
}

type CreateMessageSuccess = Extract<Awaited<ReturnType<typeof createCommunityMessage>>, { ok: true }>

export type CreateMessageWithThreadResult =
  | {
    ok: true
    message: CreateMessageSuccess["row"]
    attachments: CreateMessageSuccess["attachments"]
    authorResourceProfile?: CreateMessageSuccess["authorResourceProfile"]
    thread: Awaited<ReturnType<typeof queries.communityChannel.createChannel>>
    deduped?: boolean
  }
  | { ok: false; status: number; error: string }

export async function createMessageWithThread(params: {
  db: Database
  authorId: string
  authorKind: "human" | "bot"
  parentChannelId: string
  serverId: string
  body: IncomingMessageBody
  threadName?: string
  attachmentIds?: string[]
  clientNonce?: string
  skipNoncePrecheck?: boolean
  expectedSeq?: number
  initialSeq?: number
  source?: "cli" | "daemon-http" | "web"
  extraStatementsForMessage?: (messageId: string) => unknown[]
  extraStatementsForThread?: (threadId: string) => unknown[]
  embeds?: string
}): Promise<CreateMessageWithThreadResult> {
  const { db, authorId, parentChannelId, serverId } = params
  const content = typeof params.body.content === "string" ? params.body.content : ""
  const threadName = (params.threadName?.trim() || content.trim() || "thread").slice(0, MAX_CHANNEL_NAME_LENGTH)
  const threadId = nanoid()
  const threadExtraStatements = params.extraStatementsForThread?.(threadId) ?? []
  const extraStatementsForMessage = params.extraStatementsForMessage || threadExtraStatements.length > 0
    ? (messageId: string) => [
        ...(params.extraStatementsForMessage?.(messageId) ?? []),
        ...threadExtraStatements,
      ]
    : undefined
  const created = await createCommunityMessage({
    db,
    authorId,
    authorKind: params.authorKind,
    target: { kind: "forum", channelId: parentChannelId, serverId },
    body: params.body,
    source: params.source,
    attachmentIds: params.attachmentIds,
    clientNonce: params.clientNonce,
    ...(params.skipNoncePrecheck ? { skipNoncePrecheck: true } : {}),
    expectedSeq: params.expectedSeq,
    ...(params.initialSeq !== undefined ? { initialSeq: params.initialSeq } : {}),
    extraStatementsForMessage,
    embeds: params.embeds,
    forumThread: {
      id: threadId,
      serverId,
      name: threadName,
    },
  })
  if (!created.ok) return { ok: false, status: created.status, error: created.error }
  const childChannel = await queries.communityChannel.getThreadChannelByParentMessage(db, parentChannelId, created.row.id)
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
