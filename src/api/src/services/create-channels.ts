import {
  channelCreation,
  communityChannelResourceFromStorage,
  CommunityResourceWsEventSchema,
  deriveThreadName,
  evaluateChannelCapability,
  evaluateServerCapability,
  formatAccessDeniedError,
  formatCanonicalRef,
  formatHandle,
  isChannelBotDefaultPermission,
  isChannelPostingPolicy,
  isChannelType,
  isNullableChannelDefaultNotificationLevel,
  MAX_CHANNEL_NAME_LENGTH,
  MAX_CHANNEL_TOPIC_LENGTH,
  MAX_CHANNELS_PER_SERVER,
  MAX_INITIAL_CHANNEL_MEMBERS,
  MAX_THREAD_NAME_LENGTH,
  normalizeServerPolicy,
  parseNameAndTag,
  PARTICIPANT_SOURCE,
  slugify,
  truncateChannelTitle,
  WS_EVENTS,
  type ChannelBotDefaultPermission,
  type ChannelDefaultNotificationLevel,
  type ChannelPostingPolicy,
  type ChannelType,
  type StoredChannelType,
} from "@alook/shared"
import { queries, withD1Retry } from "@alook/shared/db"
import { createWithCollisionPolicy, requireMessageBearingSurface } from "./channel-write-guard"
import { guardDmOpen } from "./dm-guard"
import { broadcastDeliveriesSafe, buildBotFollowUpdateEvent, fanOutToChannel, fanOutToServerMembers, trackLifetime, type ApiFanoutDeps } from "./fanout"
import { generateApiId } from "./member-dto"
import {
  createCommunityMessage,
  type ApiIncomingMessageBody,
} from "./message-create"
import type { ApiCommunityActor } from "../types"
import type { ApiDispatchDeps } from "./message-dispatcher"
import {
  canCommunicateInServerChannel,
  evaluatePrefetchedMessageSurfaceAccess,
  requireChannelMember,
  requireMessageSurfaceAccess,
  requireServerMember,
  resolveBotServerCreateTarget,
} from "./permissions"

const foldAsciiCase = (value: string) => value.replace(/[A-Z]/g, (ch) => ch.toLowerCase())

export type ApiCommunityOperationResult<T, EStatus extends number = number> =
  | { ok: true; value: T }
  | { ok: false; status: EStatus; error: string }

type ApiCreateServerChannelResult =
  | {
      ok: true
      value: ReturnType<typeof communityChannelResourceFromStorage>
      isPrivate: boolean
      ref?: string
      categoryName?: string
      memberHandles?: string[]
    }
  | { ok: false; status: number; error: string }

export async function createServerChannelForUser(
  deps: ApiFanoutDeps,
  params: {
    serverId?: string
    serverHandle?: unknown
    actorUserId: string
    actorKind?: "human" | "bot"
    ownerUserId?: string
    name?: unknown
    type?: unknown
    categoryId?: unknown
    categoryName?: unknown
    topic?: unknown
    postingPolicy?: unknown
    botDefaultPermission?: unknown
    defaultNotificationLevel?: unknown
    memberIds?: unknown
    memberHandles?: unknown
  },
): Promise<ApiCreateServerChannelResult> {
  const { db } = deps
  const { actorUserId } = params
  const isBot = params.actorKind === "bot"

  let serverId: string
  let creatorUserId: string
  let effectiveRole: string | null

  if (isBot) {
    const target = await resolveBotServerCreateTarget(db, {
      serverId: params.serverId,
      serverHandle: params.serverHandle,
      botUserId: actorUserId,
      ownerUserId: params.ownerUserId,
    })
    if (!target.ok) return { ok: false, status: target.status, error: target.error }
    serverId = target.serverId
    creatorUserId = params.ownerUserId!
    effectiveRole = target.ownerRole
  } else {
    if (!params.serverId) {
      return { ok: false, status: 400, error: "serverId is required" }
    }
    serverId = params.serverId
    const auth = await requireServerMember(db, serverId, actorUserId)
    if (!auth.ok) return { ok: false, status: auth.status, error: auth.error }
    creatorUserId = actorUserId
    effectiveRole = auth.value.role
  }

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
  if (
    params.categoryId !== undefined
    && params.categoryId !== null
    && params.categoryName !== undefined
  ) {
    return { ok: false, status: 400, error: "category and categoryId are mutually exclusive" }
  }
  if (params.memberIds !== undefined && params.memberHandles !== undefined) {
    return { ok: false, status: 400, error: "members and memberIds are mutually exclusive" }
  }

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
    if (params.memberIds.length > MAX_INITIAL_CHANNEL_MEMBERS) {
      return {
        ok: false,
        status: 400,
        error: `at most ${MAX_INITIAL_CHANNEL_MEMBERS} initial members can be added at once`,
      }
    }
    initialMemberIds = [
      ...new Set(
        params.memberIds
          .map((id) => id.trim())
          .filter((id) => id !== creatorUserId && (!isBot || id !== actorUserId)),
      ),
    ]
  }

  const parsedMemberHandles: Array<{ raw: string; name: string; discriminator: string }> = []
  if (params.memberHandles !== undefined) {
    if (
      !Array.isArray(params.memberHandles)
      || !params.memberHandles.every((handle) => typeof handle === "string" && handle.trim().length > 0)
    ) {
      return {
        ok: false,
        status: 400,
        error: "members must be an array of handles in name#0042 format",
      }
    }
    if (params.memberHandles.length > MAX_INITIAL_CHANNEL_MEMBERS) {
      return {
        ok: false,
        status: 400,
        error: `at most ${MAX_INITIAL_CHANNEL_MEMBERS} initial members can be added at once`,
      }
    }
    for (const rawItem of params.memberHandles) {
      const normalized = rawItem.trim().replace(/^@/, "")
      const parsed = parseNameAndTag(normalized)
      if (!parsed) {
        return {
          ok: false,
          status: 400,
          error: `invalid member handle "${rawItem.trim()}", expected name#0042`,
        }
      }
      parsedMemberHandles.push({ raw: normalized, ...parsed })
    }
  }

  let resolvedCategoryId: string | undefined =
    typeof params.categoryId === "string" && params.categoryId ? params.categoryId : undefined
  let resolvedCategoryName: string | undefined
  let isPrivateCategory = false
  if (params.categoryName !== undefined) {
    if (typeof params.categoryName !== "string" || !params.categoryName.trim()) {
      return { ok: false, status: 400, error: "category must be a non-empty string" }
    }
    const targetName = params.categoryName.trim()
    const categories = await queries.communityCategory.listCategoriesByServer(db, serverId)
    const exact = categories.find((cat) => cat.name === targetName)
    let matched = exact
    if (!matched) {
      const lower = targetName.toLowerCase()
      const ciMatches = categories.filter((cat) => cat.name.toLowerCase() === lower)
      if (ciMatches.length > 1) {
        return { ok: false, status: 409, error: `category name is ambiguous: ${targetName}` }
      }
      matched = ciMatches[0]
    }
    if (!matched) {
      return { ok: false, status: 404, error: `category not found: ${targetName}` }
    }
    resolvedCategoryId = matched.id
    resolvedCategoryName = matched.name
    isPrivateCategory = !!matched.private
  } else if (resolvedCategoryId) {
    const category = await queries.communityCategory.getCategory(db, resolvedCategoryId)
    if (!category || category.serverId !== serverId) {
      return { ok: false, status: 404, error: "category not found" }
    }
    resolvedCategoryName = category.name
    isPrivateCategory = !!category.private
  }

  const serverRow = await queries.communityServer.getServer(db, serverId)
  if (!serverRow) {
    return { ok: false, status: 404, error: "server not found" }
  }
  const canCreate = evaluateServerCapability(
    { userId: creatorUserId, role: effectiveRole },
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
      { userId: creatorUserId, role: effectiveRole },
      "channel.manage_posting_policy",
      { isPrivate: isPrivateCategory, isCreator: true, isChannelMember: true },
    )
    if (!canSetPolicy) {
      return { ok: false, status: 403, error: "admin permission required" }
    }
  }

  if (!isPrivateCategory && (parsedMemberHandles.length > 0 || initialMemberIds.length > 0)) {
    return {
      ok: false,
      status: 400,
      error: `${parsedMemberHandles.length > 0 ? "members" : "memberIds"} is only supported for private channels`,
    }
  }
  const foundHandleByUserId = new Map<string, string>()
  if (parsedMemberHandles.length > 0) {
    const foundMembers = await queries.communityMember.findServerMembersByHandles(
      db,
      serverId,
      parsedMemberHandles.map(({ name: handleName, discriminator }) => ({
        name: handleName,
        discriminator,
      })),
    )
    const foundByKey = new Map(
      foundMembers.map((row) => [
        `${foldAsciiCase(row.userName)}\0${row.discriminator}`,
        row.userId,
      ]),
    )
    for (const row of foundMembers) {
      foundHandleByUserId.set(row.userId, formatHandle(row.userName, row.discriminator))
    }
    const resolvedIds: string[] = []
    for (const h of parsedMemberHandles) {
      const uid = foundByKey.get(`${foldAsciiCase(h.name)}\0${h.discriminator}`)
      if (!uid) {
        return { ok: false, status: 400, error: `user is not a member of this server: ${h.raw}` }
      }
      if (uid !== creatorUserId && (!isBot || uid !== actorUserId)) {
        resolvedIds.push(uid)
      }
    }
    initialMemberIds = [...new Set(resolvedIds)]
  } else if (initialMemberIds.length > 0) {
    const existingMembers = await queries.communityMember.getMembersByUserIds(
      db,
      serverId,
      initialMemberIds,
    )
    const validIds = new Set(existingMembers.map((row) => row.userId))
    if (initialMemberIds.some((id) => !validIds.has(id))) {
      return { ok: false, status: 400, error: "user is not a member of this server" }
    }
  }

  if (isPrivateCategory && initialMemberIds.length > 0) {
    const plannedMemberUserIds = isBot
      ? [creatorUserId, actorUserId, ...initialMemberIds]
      : [creatorUserId, ...initialMemberIds]
    const restrictedBots = await queries.communityMember.findRestrictedBotsForPrivateChannelAdd(
      db,
      {
        serverId,
        channelCreatorId: creatorUserId,
        candidateUserIds: initialMemberIds,
        plannedMemberUserIds,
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

  const channelCount = await queries.communityChannel.countServerChannels(db, serverId)
  if (channelCount >= MAX_CHANNELS_PER_SERVER) {
    return {
      ok: false,
      status: 409,
      error: `channel limit reached (max ${MAX_CHANNELS_PER_SERVER} per server)`,
    }
  }

  const effectiveType: StoredChannelType = type === "forum" ? "forum" : "text"
  const createResult = await createWithCollisionPolicy(channelCreation(effectiveType), {
    attempt: () =>
      queries.communityChannel.createChannel(db, {
        serverId,
        categoryId: resolvedCategoryId || null,
        name,
        type,
        topic,
        ...(postingPolicy ? { postingPolicy } : {}),
        ...(botDefaultPermission ? { botDefaultPermission } : {}),
        ...(defaultNotificationLevel !== undefined ? { defaultNotificationLevel } : {}),
        creatorId: creatorUserId,
      }),
    onReject: () => ({ status: 409, error: "a channel with this name already exists" }),
  })
  if (!createResult.ok) {
    return { ok: false, status: createResult.status, error: createResult.error }
  }
  const row = createResult.value

  let resolvedMemberHandles: string[] | undefined
  if (isPrivateCategory) {
    const privateMemberIds = [
      ...new Set([creatorUserId, ...(isBot ? [actorUserId] : []), ...initialMemberIds]),
    ]
    await queries.communityChannel.createChannelMembers(db, {
      channelId: row.id,
      userIds: privateMemberIds,
      addedBy: creatorUserId,
    })
    if (isBot) {
      const missingIds = privateMemberIds.filter((id) => !foundHandleByUserId.has(id))
      if (missingIds.length > 0) {
        const users = await queries.user.getUsersByIds(db, missingIds)
        for (const u of users) {
          if (u.name && u.discriminator) {
            foundHandleByUserId.set(u.id, formatHandle(u.name, u.discriminator))
          }
        }
      }
      const handles = privateMemberIds
        .map((id) => foundHandleByUserId.get(id))
        .filter((h): h is string => Boolean(h))
      resolvedMemberHandles = [...new Set(handles)].sort((a, b) => a.localeCompare(b))
    }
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

  const ref = serverRow.discriminator
    ? (formatCanonicalRef({
        type: effectiveType,
        serverHandle: formatHandle(serverRow.name, serverRow.discriminator),
        name: row.name,
      }) ?? undefined)
    : undefined

  return {
    ok: true,
    value: channel,
    isPrivate: isPrivateCategory,
    ...(ref ? { ref } : {}),
    ...(resolvedCategoryName ? { categoryName: resolvedCategoryName } : {}),
    ...(resolvedMemberHandles ? { memberHandles: resolvedMemberHandles } : {}),
  }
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

const positiveOpenerSeq = (seq: unknown): number | undefined =>
  typeof seq === "number" && Number.isSafeInteger(seq) && seq > 0 ? seq : undefined

export async function createThreadForUser(
  deps: ApiFanoutDeps,
  params: { messageId: string; actorUserId: string; name?: unknown },
): Promise<
  ApiCommunityOperationResult<
    Awaited<ReturnType<typeof queries.communityChannel.createChannel>> & { openerSeq?: number }
  >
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
  if (channel.type === "dm") {
    return { ok: false, status: 400, error: "can't start a thread on a DM message" }
  }
  if (!["text", "forum", "thread", "group_dm"].includes(channel.type ?? "")) {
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
    if (!canPost) {
      const reason = auth.value.surface === "channel" ? auth.value.writeBlockedReason : null
      return {
        ok: false,
        status: 403,
        error: formatAccessDeniedError(reason, "This channel is read-only"),
      }
    }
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
    if (!name || name.length > MAX_THREAD_NAME_LENGTH) {
      return {
        ok: false,
        status: 400,
        error: `name must be 1-${MAX_THREAD_NAME_LENGTH} characters`,
      }
    }
  }

  const openerSeq = positiveOpenerSeq(message.seq)
  const openerField = openerSeq !== undefined ? { openerSeq } : {}

  const existingThread = preflight
    ? preflight.existingThread
    : await queries.communityChannel.getThreadChannelByParentMessage(
        db,
        message.channelId,
        messageId,
      )
  if (existingThread) return { ok: true, value: { ...existingThread, ...openerField } }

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

  return { ok: true, value: { ...childChannel, ...openerField } }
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
      mentionResolution?: CreateMessageSuccess["mentionResolution"]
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
    authorOwnerUserId?: string
    parentChannelId: string
    serverId: string | null
    body: ApiIncomingMessageBody
    threadName?: string
    dmOtherUserId?: string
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
  const explicitThreadName = params.threadName?.trim()
  const threadName = explicitThreadName
    ? truncateChannelTitle(explicitThreadName, MAX_THREAD_NAME_LENGTH)
    : deriveThreadName(content, "thread", 16, MAX_THREAD_NAME_LENGTH)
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
    ...(params.authorOwnerUserId ? { authorOwnerUserId: params.authorOwnerUserId } : {}),
    target: params.dmOtherUserId
      ? { kind: "dm", channelId: parentChannelId, otherUserId: params.dmOtherUserId }
      : { kind: "forum", channelId: parentChannelId, serverId: serverId! },
    ...(params.dmOtherUserId ? { type: "thread_created" } : {}),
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
      ...(params.dmOtherUserId
        ? {
            creatorId: params.authorKind === "bot" ? params.dmOtherUserId : authorId,
            participantIds: [authorId, params.dmOtherUserId],
          }
        : {}),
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
    ...(created.mentionResolution ? { mentionResolution: created.mentionResolution } : {}),
    ...(created.broadcast ? { broadcast: created.broadcast } : {}),
    thread: childChannel,
    ...(created.deduped ? { deduped: true } : {}),
  }
}

export async function createDmThreadForOwnerBot(
  deps: ApiDispatchDeps,
  actor: ApiCommunityActor,
  body: { parentChannelId?: unknown; botId?: unknown; name?: unknown },
) {
  const name = body.name === undefined ? "New chat" : typeof body.name === "string" ? body.name.trim() : ""
  if (!name || name.length > MAX_THREAD_NAME_LENGTH) {
    return { ok: false as const, status: 400 as const, error: `name must be 1-${MAX_THREAD_NAME_LENGTH} characters` }
  }
  const parentId = typeof body.parentChannelId === "string" ? body.parentChannelId.trim() : ""
  const reqBotId = typeof body.botId === "string" ? body.botId.trim() : ""
  if (!parentId && !reqBotId) return { ok: false as const, status: 400 as const, error: "parentChannelId or botId required" }
  const isBot = actor.kind === "bot"
  const ownerId = isBot ? actor.ownerUserId : actor.userId
  const dmPeer = parentId ? await queries.communityDm.getDMPeer(deps.db, parentId, actor.userId) : null
  const botId = isBot ? actor.userId : (dmPeer?.otherUserId ?? reqBotId)
  const badParent = Boolean(parentId && (!dmPeer || (isBot ? dmPeer.otherUserId !== ownerId : reqBotId && dmPeer.otherUserId !== reqBotId)))
  const ownedBot = !isBot && !badParent ? await queries.communityBot.getBotOwnedBy(deps.db, botId, ownerId) : null
  if ((isBot && (!actor.isActive || (reqBotId && reqBotId !== actor.userId))) || badParent || (!isBot && !ownedBot?.isActive)) {
    return { ok: false as const, status: 403 as const, error: "forbidden: owner/owned active bot DM only" }
  }
  const [blocked, peer] = await Promise.all([
    queries.communityFriendship.isBlocked(deps.db, ownerId, botId),
    isBot ? queries.user.getUserPublic(deps.db, ownerId) : Promise.resolve(ownedBot),
  ])
  if (blocked) return { ok: false as const, status: 403 as const, error: "blocked" }
  if (!peer) return { ok: false as const, status: 403 as const, error: "forbidden: owner/owned active bot DM only" }
  const dmId = parentId || (await queries.communityDm.createOrGetDM(deps.db, { userId1: ownerId, userId2: botId })).id
  const created = await createMessageWithThread(deps, {
    authorId: actor.userId, authorKind: isBot ? "bot" : "human", parentChannelId: dmId, serverId: null,
    body: { content: name }, threadName: name, skipAuthorWatermark: true,
    source: isBot ? "cli" : "web", dmOtherUserId: isBot ? ownerId : botId,
  })
  if (!created.ok) return { ok: false as const, status: created.status, error: created.error }
  const ref = formatCanonicalRef({
    type: "thread",
    peerSegment: formatHandle(peer.name, peer.discriminator),
    rootSeq: created.message.seq,
  }) ?? undefined
  return {
    ok: true as const,
    value: {
      channel: created.thread,
      openerSeq: created.message.seq,
      ...(ref ? { ref } : {}),
    },
  }
}
