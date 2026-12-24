import { channelCreation, communityChannelResourceFromStorage, CommunityResourceWsEventSchema, evaluateChannelCapability, evaluateServerCapability, isChannelBotDefaultPermission, isChannelPostingPolicy, isChannelType, isNullableChannelDefaultNotificationLevel, MAX_CHANNEL_NAME_LENGTH, MAX_CHANNEL_TOPIC_LENGTH, normalizeServerPolicy, PARTICIPANT_SOURCE, slugify, WS_EVENTS, type ChannelBotDefaultPermission, type ChannelDefaultNotificationLevel, type ChannelPostingPolicy, type ChannelType, type StoredChannelType } from "@alook/shared"
import { queries, withD1Retry } from "@alook/shared/db"
import { createWithCollisionPolicy, requireMessageBearingSurface } from "./channel-write-guard"
import { guardDmOpen } from "./dm-guard"
import { broadcastDeliveriesSafe, buildBotFollowUpdateEvent, fanOutToChannel, fanOutToServerMembers, trackLifetime, type ApiFanoutDeps } from "./fanout"
import { generateApiId } from "./member-dto"
import {
  createCommunityMessage,
  type ApiIncomingMessageBody,
} from "./message-create"
import type { ApiDispatchDeps } from "./message-dispatcher"
import {
  canCommunicateInServerChannel,
  evaluatePrefetchedMessageSurfaceAccess,
  requireChannelMember,
  requireMessageSurfaceAccess,
  requireServerMember,
} from "./permissions"

export type ApiCommunityOperationResult<T, EStatus extends number = number> =
  | { ok: true; value: T }
  | { ok: false; status: EStatus; error: string }

export async function createServerChannelForUser(
  deps: ApiFanoutDeps,
  params: {
    serverId: string
    actorUserId: string
    name?: unknown
    type?: unknown
    categoryId?: unknown
    topic?: unknown
    postingPolicy?: unknown
    botDefaultPermission?: unknown
    defaultNotificationLevel?: unknown
    memberIds?: unknown
  },
): Promise<ApiCommunityOperationResult<ReturnType<typeof communityChannelResourceFromStorage>>> {
  const { db } = deps
  const { serverId, actorUserId } = params

  const auth = await requireServerMember(db, serverId, actorUserId)
  if (!auth.ok) return { ok: false, status: auth.status, error: auth.error }
  const member = auth.value

  if (!params.name || typeof params.name !== "string") {
    return { ok: false, status: 400, error: "name is required" }
  }
  const trimmed = params.name.trim()
  if (!trimmed || trimmed.length > MAX_CHANNEL_NAME_LENGTH) {
    return {
      ok: false,
      status: 400,
      error: `name must be 1-${MAX_CHANNEL_NAME_LENGTH} characters`,
    }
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
    if (typeof params.topic !== "string") {
      return { ok: false, status: 400, error: "topic must be a string" }
    }
    if (params.topic.length > MAX_CHANNEL_TOPIC_LENGTH) {
      return {
        ok: false,
        status: 400,
        error: `topic must be ≤ ${MAX_CHANNEL_TOPIC_LENGTH} characters`,
      }
    }
  }
  const topic = params.topic as string | undefined
  let postingPolicy: ChannelPostingPolicy | undefined
  if (params.postingPolicy !== undefined) {
    if (!isChannelPostingPolicy(params.postingPolicy)) {
      return {
        ok: false,
        status: 400,
        error: "postingPolicy must be 'everyone' or 'admins_only'",
      }
    }
    postingPolicy = params.postingPolicy
  }
  let botDefaultPermission: ChannelBotDefaultPermission | undefined
  if (params.botDefaultPermission !== undefined) {
    if (!isChannelBotDefaultPermission(params.botDefaultPermission)) {
      return {
        ok: false,
        status: 400,
        error: "botDefaultPermission must be 'write', 'read', or 'none'",
      }
    }
    botDefaultPermission = params.botDefaultPermission
  }
  let defaultNotificationLevel: ChannelDefaultNotificationLevel | null | undefined
  if (params.defaultNotificationLevel !== undefined) {
    if (!isNullableChannelDefaultNotificationLevel(params.defaultNotificationLevel)) {
      return {
        ok: false,
        status: 400,
        error: "defaultNotificationLevel must be 'all', 'mentions', 'nothing', or null",
      }
    }
    defaultNotificationLevel = params.defaultNotificationLevel
  }
  const categoryId = typeof params.categoryId === "string" ? params.categoryId : undefined
  let initialMemberIds: string[] = []
  if (params.memberIds !== undefined) {
    if (
      !Array.isArray(params.memberIds)
      || !params.memberIds.every((id) => typeof id === "string" && id.trim().length > 0)
    ) {
      return {
        ok: false,
        status: 400,
        error: "memberIds must be an array of non-empty user IDs",
      }
    }
    initialMemberIds = [
      ...new Set(params.memberIds.map((id) => id.trim()).filter((id) => id !== actorUserId)),
    ]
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
  if (
    postingPolicy === "admins_only"
    || (botDefaultPermission !== undefined && botDefaultPermission !== "write")
    || (defaultNotificationLevel !== undefined && defaultNotificationLevel !== null)
  ) {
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
      return {
        ok: false,
        status: 400,
        error: "memberIds is only supported for private channels",
      }
    }
    const existingMembers = await queries.communityMember.getMembersByUserIds(
      db,
      serverId,
      initialMemberIds,
    )
    const validIds = new Set(existingMembers.map((row) => row.userId))
    if (initialMemberIds.some((id) => !validIds.has(id))) {
      return { ok: false, status: 400, error: "user is not a member of this server" }
    }
    const restrictedBots = await queries.communityMember.findRestrictedBotsForPrivateChannelAdd(
      db,
      {
        serverId,
        channelCreatorId: actorUserId,
        candidateUserIds: initialMemberIds,
        plannedMemberUserIds: [actorUserId, ...initialMemberIds],
      },
    )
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
    attempt: () =>
      queries.communityChannel.createChannel(db, {
        serverId,
        categoryId: categoryId || null,
        name,
        type,
        topic,
        ...(postingPolicy ? { postingPolicy } : {}),
        ...(botDefaultPermission ? { botDefaultPermission } : {}),
        ...(defaultNotificationLevel !== undefined ? { defaultNotificationLevel } : {}),
        creatorId: actorUserId,
      }),
    onReject: () => ({ status: 409, error: "a channel with this name already exists" }),
  })
  if (!createResult.ok) {
    return { ok: false, status: createResult.status, error: createResult.error }
  }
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
  const event = CommunityResourceWsEventSchema.parse({
    type: WS_EVENTS.CHANNEL_CREATE,
    serverId,
    channel,
  })

  if (isPrivateCategory) {
    await fanOutToChannel(deps, row.id, event)
  } else {
    await fanOutToServerMembers(deps, serverId, event)
  }

  return { ok: true, value: channel }
}

export async function createDmForUser(
  deps: Pick<ApiFanoutDeps, "db">,
  params: { actorUserId: string; peerUserId?: unknown },
): Promise<
  ApiCommunityOperationResult<Awaited<ReturnType<typeof queries.communityDm.createOrGetDM>>>
> {
  if (!params.peerUserId || typeof params.peerUserId !== "string") {
    return { ok: false, status: 400, error: "userId is required" }
  }

  const guard = await guardDmOpen(deps.db, params.actorUserId, params.peerUserId)
  if (!guard.ok) return { ok: false, status: guard.status, error: guard.error }

  const dm = await queries.communityDm.createOrGetDM(deps.db, {
    userId1: params.actorUserId,
    userId2: params.peerUserId,
  })

  return { ok: true, value: dm }
}

export async function createThreadForUser(
  deps: ApiFanoutDeps,
  params: { messageId: string; actorUserId: string; name?: unknown },
): Promise<
  ApiCommunityOperationResult<Awaited<ReturnType<typeof queries.communityChannel.createChannel>>>
> {
  const { db } = deps
  const { messageId, actorUserId } = params

  const canPreflightBatch =
    typeof db.batch === "function"
    && typeof queries.communityThreadCreate?.batchReadThreadCreatePreflight === "function"

  const preflight = canPreflightBatch
    ? await withD1Retry(
        () => queries.communityThreadCreate.batchReadThreadCreatePreflight(db, messageId, actorUserId),
        { route: "createThreadForUser.preflight" },
      )
    : null

  const message = preflight ? preflight.message : await queries.communityMessage.getMessage(db, messageId)
  if (!message || message.deletedAt) return { ok: false, status: 404, error: "message not found" }
  if (!message.channelId) return { ok: false, status: 400, error: "message is not in a channel" }

  const auth = preflight
    ? evaluatePrefetchedMessageSurfaceAccess(preflight.surfaceContext, actorUserId, {
        isActiveOwnerBot: preflight.actorIsActiveOwnerBot,
      })
    : await requireMessageSurfaceAccess(db, message.channelId, actorUserId)
  if (!auth.ok) {
    return {
      ok: false,
      status: auth.status,
      error: auth.status === 404 ? "message not found" : auth.error,
    }
  }
  const channel = auth.value.channel
  if (!["text", "forum", "thread", "dm", "group_dm"].includes(channel.type ?? "")) {
    return { ok: false, status: 404, error: "message not found" }
  }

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
    const canPost =
      auth.value.canSend !== undefined
        ? auth.value.canSend
        : await canCommunicateInServerChannel(db, channel, actorUserId)
    if (!canPost) return { ok: false, status: 403, error: "This channel is read-only" }
  }

  let name: string
  if (params.name === undefined) {
    const source = message.content?.trim() ?? ""
    name = source ? source.slice(0, 40) : "Thread"
  } else {
    if (typeof params.name !== "string") {
      return { ok: false, status: 400, error: "name is required" }
    }
    name = params.name.trim()
    if (!name || name.length > MAX_CHANNEL_NAME_LENGTH) {
      return {
        ok: false,
        status: 400,
        error: `name must be 1-${MAX_CHANNEL_NAME_LENGTH} characters`,
      }
    }
  }

  const existingThread = preflight
    ? preflight.existingThread
    : await queries.communityChannel.getThreadChannelByParentMessage(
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
    const authorStillMember = preflight
      ? evaluatePrefetchedMessageSurfaceAccess(preflight.authorSurfaceContext, message.authorId).ok
      : (await requireChannelMember(db, message.channelId, message.authorId)).ok
    if (authorStillMember) {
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
    if (channel.type === "text" || channel.type === "group_dm") {
      const work = (async () => {
        const followingBots = await queries.communityBotFollow
          .listFollowingBotsForParentMessage(db, {
            messageId,
            threadChannelId: childChannel.id,
          })
          .catch(() => [])
        if (followingBots.length === 0) return
        const updatedAt = new Date().toISOString()
        await broadcastDeliveriesSafe(
          deps,
          followingBots.map((bot) => ({
            userId: bot.ownerUserId,
            event: buildBotFollowUpdateEvent({
              channelId: childChannel.id,
              serverId: childChannel.serverId ?? null,
              botId: bot.id,
              state: "following",
              updatedAt,
              bot,
            }),
          })),
        )
      })().catch(() => undefined)
      trackLifetime(deps, work)
    }
  }

  return { ok: true, value: childChannel }
}

type CreateMessageSuccess = Extract<
  Awaited<ReturnType<typeof createCommunityMessage>>,
  { ok: true }
>

export type ApiCreateMessageWithThreadResult =
  | {
      ok: true
      message: CreateMessageSuccess["row"]
      attachments: CreateMessageSuccess["attachments"]
      authorResourceProfile?: CreateMessageSuccess["authorResourceProfile"]
      attentionIds?: CreateMessageSuccess["attentionIds"]
      broadcast?: CreateMessageSuccess["broadcast"]
      thread: NonNullable<Awaited<ReturnType<typeof queries.communityChannel.getChannel>>>
      deduped?: boolean
    }
  | { ok: false; status: number; error: string; code?: string; hint?: string }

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
    deferBroadcast?: boolean
    resolvedChannel?: Parameters<typeof createCommunityMessage>[1]["resolvedChannel"]
    resolvedChannelIsPrivate?: boolean
    source?: "cli" | "daemon-http" | "web"
    extraStatementsForMessage?: (messageId: string) => unknown[]
    extraStatementsForThread?: (threadId: string) => unknown[]
    embeds?: string
    skipAuthorWatermark?: boolean
  },
): Promise<ApiCreateMessageWithThreadResult> {
  const { db } = deps
  const { authorId, parentChannelId, serverId } = params
  const content = typeof params.body.content === "string" ? params.body.content : ""
  const threadName = (params.threadName?.trim() || content.trim() || "thread").slice(
    0,
    MAX_CHANNEL_NAME_LENGTH,
  )
  const threadId = generateApiId()
  const threadExtraStatements = params.extraStatementsForThread?.(threadId) ?? []
  const extraStatementsForMessage =
    params.extraStatementsForMessage || threadExtraStatements.length > 0
      ? (messageId: string) => [
          ...(params.extraStatementsForMessage?.(messageId) ?? []),
          ...threadExtraStatements,
        ]
      : undefined
  const created = await createCommunityMessage(deps, {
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
    ...(params.deferBroadcast ? { deferBroadcast: true } : {}),
    ...(params.resolvedChannel ? { resolvedChannel: params.resolvedChannel } : {}),
    ...(params.resolvedChannelIsPrivate !== undefined
      ? { resolvedChannelIsPrivate: params.resolvedChannelIsPrivate }
      : {}),
    extraStatementsForMessage,
    embeds: params.embeds,
    ...(params.skipAuthorWatermark ? { skipAuthorWatermark: true } : {}),
    forumThread: {
      id: threadId,
      serverId,
      name: threadName,
    },
  })
  if (!created.ok) {
    return {
      ok: false,
      status: created.status,
      error: created.error,
      ...(created.code ? { code: created.code } : {}),
      ...(created.hint ? { hint: created.hint } : {}),
    }
  }
  const childChannel =
    !created.deduped && created.createdThread
      ? created.createdThread
      : await queries.communityChannel.getThreadChannelByParentMessage(
          db,
          parentChannelId,
          created.row.id,
        )
  if (!childChannel) throw new Error("committed forum opener is missing its thread")

  return {
    ok: true,
    message: created.row,
    attachments: created.attachments,
    ...(created.authorResourceProfile
      ? { authorResourceProfile: created.authorResourceProfile }
      : {}),
    ...(created.attentionIds ? { attentionIds: created.attentionIds } : {}),
    ...(created.broadcast ? { broadcast: created.broadcast } : {}),
    thread: childChannel,
    ...(created.deduped ? { deduped: true } : {}),
  }
}

export async function restoreArchivedSidechat(
  db: ApiDispatchDeps["db"],
  fanoutDeps: ApiFanoutDeps,
  params: {
    ownerBotDmId: string
    threadId: string
    ownerId: string
    botId: string
  },
): Promise<void> {
  await queries.communityChannel.updateChannel(db, params.threadId, { archived: 0 })
  await queries.communityDm.restoreSidechatParticipants(
    db,
    params.threadId,
    params.ownerId,
    params.botId,
  )
  await fanOutToChannel(
    fanoutDeps,
    params.ownerBotDmId,
    CommunityResourceWsEventSchema.parse({
      type: WS_EVENTS.CHILD_CHANNEL_UPDATE,
      parentChannelId: params.ownerBotDmId,
      channelId: params.threadId,
      changes: { archived: false },
    }),
  )
}

export async function createBotSidechatOpenerAndThread(
  dispatchDeps: ApiDispatchDeps,
  fanoutDeps: ApiFanoutDeps,
  params: {
    ownerId: string
    botId: string
    ownerBotDmId: string
    title: string
    cloneId?: string
    origin: "owner" | "bot"
    clientNonce?: string
  },
): Promise<
  | {
      ok: true
      thread: NonNullable<Awaited<ReturnType<typeof queries.communityChannel.getChannel>>>
      openerId: string
      openerSeq: number
      created: boolean
    }
  | { ok: false; status: 400 | 403 | 404 | 409 | 429; error: string }
> {
  const { db } = dispatchDeps
  const { ownerId, botId, ownerBotDmId, title, cloneId, origin, clientNonce } = params
  const threadId = generateApiId()
  const createdAt = new Date().toISOString()

  const openerResult = await createCommunityMessage(dispatchDeps, {
    authorId: ownerId,
    authorKind: "human",
    target: { kind: "dm", channelId: ownerBotDmId, otherUserId: botId },
    type: "system",
    body: { content: `Started sidechat: ${title}` },
    embeds: JSON.stringify([
      { kind: "sidechat_created", title, ...(cloneId ? { cloneId } : {}), origin },
    ]),
    ...(clientNonce ? { clientNonce } : {}),
    source: "web",
    explicitMentionedUserIds: [],
    skipAuthorWatermark: true,
    deferBroadcast: true,
    extraStatementsForMessage: (messageId) =>
      queries.communityDm.buildSidechatThreadStatements(db, {
        threadId,
        ownerBotDmId,
        parentMessageId: messageId,
        title,
        ownerId,
        botId,
        createdAt,
      }),
  })
  if (!openerResult.ok) {
    return { ok: false, status: openerResult.status, error: openerResult.error }
  }

  if (openerResult.deduped) {
    if (openerResult.row.deletedAt) {
      return { ok: false, status: 409, error: "sidechat opener was deleted" }
    }
    const existingThread = await queries.communityChannel.getThreadChannelByParentMessage(
      db,
      ownerBotDmId,
      openerResult.row.id,
    )
    if (!existingThread) {
      return { ok: false, status: 409, error: "sidechat thread missing for opener" }
    }
    if (existingThread.archived) {
      await restoreArchivedSidechat(db, fanoutDeps, {
        ownerBotDmId,
        threadId: existingThread.id,
        ownerId,
        botId,
      })
    }
    return {
      ok: true,
      thread: existingThread.archived ? { ...existingThread, archived: 0 } : existingThread,
      openerId: openerResult.row.id,
      openerSeq: openerResult.row.seq,
      created: false,
    }
  }

  const thread: NonNullable<Awaited<ReturnType<typeof queries.communityChannel.getChannel>>> = {
    id: threadId,
    serverId: null,
    categoryId: null,
    name: title,
    type: "thread",
    topic: "",
    position: 0,
    parentChannelId: ownerBotDmId,
    creatorId: ownerId,
    messageCount: 0,
    archived: 0,
    parentMessageId: openerResult.row.id,
    lastMessageAt: null,
    createdAt,
    postingPolicy: "everyone",
    botDefaultPermission: "write",
    defaultNotificationLevel: null,
  }

  const event = CommunityResourceWsEventSchema.parse({
    type: WS_EVENTS.CHILD_CHANNEL_CREATE,
    parentChannelId: ownerBotDmId,
    channel: communityChannelResourceFromStorage(thread),
    parentMessageId: openerResult.row.id,
  })
  await fanOutToChannel(fanoutDeps, ownerBotDmId, event)
  await openerResult.broadcast?.()

  return {
    ok: true,
    thread,
    openerId: openerResult.row.id,
    openerSeq: openerResult.row.seq,
    created: true,
  }
}
